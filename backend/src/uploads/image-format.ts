import { BadRequestException } from '@nestjs/common';
import { open, rename, unlink } from 'node:fs/promises';
import { basename, dirname, extname, join } from 'node:path';

export type ImageFormat = { mime: string; extension: string };
/** Detect supported image formats from file bytes, never from client labels. */
export function detectImageFormat(bytes: Buffer): ImageFormat | null {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) return { mime: 'image/png', extension: '.png' };
  if (bytes.length >= 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return { mime: 'image/jpeg', extension: '.jpg' };
  if (/^GIF8[79]a$/.test(bytes.subarray(0, 6).toString('ascii'))) return { mime: 'image/gif', extension: '.gif' };
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString() === 'RIFF' && bytes.subarray(8, 12).toString() === 'WEBP') return { mime: 'image/webp', extension: '.webp' };
  return null;
}
export async function readImageFormat(filePath: string): Promise<ImageFormat | null> {
  const file = await open(filePath, 'r');
  try { const buffer = Buffer.alloc(16); const { bytesRead } = await file.read(buffer, 0, buffer.length, 0); return detectImageFormat(buffer.subarray(0, bytesRead)); }
  finally { await file.close(); }
}
export async function finalizeImageUpload(file: Express.Multer.File): Promise<void> {
  const format = await readImageFormat(file.path);
  if (!format) {
    await unlink(file.path);
    throw new BadRequestException('Содержимое файла не является поддерживаемым изображением');
  }
  const filename = basename(file.filename, extname(file.filename)) + format.extension;
  if (filename !== file.filename) {
    const target = join(dirname(file.path), filename);
    await rename(file.path, target);
    file.path = target; file.filename = filename;
  }
  file.mimetype = format.mime;
}
