import { BadRequestException, Controller, Get, NotFoundException, Param, Res } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Response } from 'express';
import { join } from 'node:path';
import sharp from 'sharp';
import { readImageFormat } from '../uploads/image-format';

/** Legacy .jpg uploads can actually contain PNG: serve the real media type. */
@Controller('seo/media')
export class MediaController {
  constructor(private readonly config: ConfigService) {}

  private async findImage(filename: string): Promise<{ path: string; mime: string }> {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,180}$/.test(filename)) throw new BadRequestException('Invalid filename');
    const path = join(this.config.get<string>('UPLOADS_DIR', '/app/uploads'), filename);
    let format: Awaited<ReturnType<typeof readImageFormat>>;
    try { format = await readImageFormat(path); }
    catch (error) { if (error.code === 'ENOENT' || error.code === 'EISDIR') throw new NotFoundException('Image not found'); throw error; }
    if (!format) throw new NotFoundException('Unsupported image');
    return { path, mime: format.mime };
  }

  @Get([':filename', 'v2/:filename'])
  async serve(@Param('filename') filename: string, @Res() response: Response): Promise<void> {
    const { path, mime } = await this.findImage(filename);
    response.type(mime);
    response.setHeader('Cache-Control', 'public, max-age=300');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.sendFile(path);
  }

  @Get('preview/:filename/cover.jpg')
  async servePreview(@Param('filename') filename: string, @Res() response: Response): Promise<void> {
    const { path } = await this.findImage(filename);
    let jpeg: Buffer;
    try {
      jpeg = await sharp(path, { limitInputPixels: 24_000_000 })
        .rotate()
        .resize(1200, 630, { fit: 'contain', background: '#ffffff' })
        .flatten({ background: '#ffffff' })
        .jpeg({ quality: 82 })
        .toBuffer();
    } catch {
      throw new NotFoundException('Image cannot be decoded');
    }
    response.type('image/jpeg');
    response.setHeader('Cache-Control', 'public, max-age=86400');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.send(jpeg);
  }
}
