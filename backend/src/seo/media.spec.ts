import { Test } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { INestApplication } from '@nestjs/common';
import { mkdtemp, writeFile, readFile, rm, access } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { MediaController } from './media.controller';
import { detectImageFormat, finalizeImageUpload } from '../uploads/image-format';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aD1sAAAAASUVORK5CYII=', 'base64');
describe('image byte format and historic mislabelled uploads', () => {
  let dir: string, app: INestApplication, base: string;
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'platforma-image-'));
    await writeFile(join(dir, 'legacy.jpg'), png);
    await writeFile(join(dir, 'fake.jpg'), '<html>not an image</html>');
    const module = await Test.createTestingModule({ controllers: [MediaController], providers: [{ provide: ConfigService, useValue: { get: () => dir } }] }).compile();
    app = module.createNestApplication(); app.setGlobalPrefix('api'); await app.listen(0, '127.0.0.1'); base = await app.getUrl();
  });
  afterAll(async () => { await app.close(); await rm(dir, { recursive: true, force: true }); });
  it('serves a legacy PNG named .jpg as image/png with unchanged bytes', async () => {
    const response = await fetch(base + '/api/seo/media/legacy.jpg');
    expect(response.status).toBe(200); expect(response.headers.get('content-type')).toBe('image/png');
    expect(Buffer.from(await response.arrayBuffer())).toEqual(png);
    expect(await readFile(join(dir, 'legacy.jpg'))).toEqual(png);
  });
  it('supports HEAD with actual image MIME and length', async () => {
    const response = await fetch(base + '/api/seo/media/v2/legacy.jpg', { method: 'HEAD' });
    expect(response.status).toBe(200); expect(response.headers.get('content-type')).toBe('image/png');
    expect(Number(response.headers.get('content-length'))).toBe(png.length);
  });
  it('rejects missing files and non-image contents', async () => {
    expect((await fetch(base + '/api/seo/media/missing.jpg')).status).toBe(404);
    expect((await fetch(base + '/api/seo/media/fake.jpg')).status).toBe(404);
  });
  it('rejects path traversal', async () => {
    const controller = new MediaController({ get: () => dir } as any);
    await expect(controller.serve('../legacy.jpg', {} as any)).rejects.toThrow('Invalid filename');
  });
  it('corrects a new upload filename and MIME from bytes rather than client .jpg', async () => {
    const path = join(dir, 'new-upload.jpg'); await writeFile(path, png);
    const file = { filename: 'new-upload.jpg', path, mimetype: 'image/jpeg' } as Express.Multer.File;
    await finalizeImageUpload(file);
    expect(file.filename).toBe('new-upload.png'); expect(file.mimetype).toBe('image/png');
    expect(await readFile(file.path)).toEqual(png); await expect(access(path)).rejects.toThrow();
  });
  it('removes uploads whose bytes are not a supported image', async () => {
    const path = join(dir, 'bad-upload.jpg'); await writeFile(path, 'not a JPEG');
    await expect(finalizeImageUpload({ filename: 'bad-upload.jpg', path } as any)).rejects.toThrow('Содержимое');
    await expect(access(path)).rejects.toThrow();
  });
  it('identifies supported signatures without trusting an extension', () => {
    expect(detectImageFormat(png)?.mime).toBe('image/png');
    expect(detectImageFormat(Buffer.from([255,216,255,224]))?.mime).toBe('image/jpeg');
    expect(detectImageFormat(Buffer.from('GIF89a'))?.mime).toBe('image/gif');
    expect(detectImageFormat(Buffer.from('RIFF0000WEBP'))?.mime).toBe('image/webp');
    expect(detectImageFormat(Buffer.from('<html>'))).toBeNull();
  });
});
