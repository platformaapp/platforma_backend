import { BadRequestException, Controller, Get, NotFoundException, Param, Res } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Response } from 'express';
import { join } from 'node:path';
import { readImageFormat } from '../uploads/image-format';

/** Legacy .jpg uploads can actually contain PNG: serve the real media type. */
@Controller('seo/media')
export class MediaController {
  constructor(private readonly config: ConfigService) {}
  @Get([':filename', 'v2/:filename'])
  async serve(@Param('filename') filename: string, @Res() response: Response): Promise<void> {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,180}$/.test(filename)) throw new BadRequestException('Invalid filename');
    const path = join(this.config.get<string>('UPLOADS_DIR', '/app/uploads'), filename);
    let format: Awaited<ReturnType<typeof readImageFormat>>;
    try { format = await readImageFormat(path); }
    catch (error) { if (error.code === 'ENOENT' || error.code === 'EISDIR') throw new NotFoundException('Image not found'); throw error; }
    if (!format) throw new NotFoundException('Unsupported image');
    response.type(format.mime);
    response.setHeader('Cache-Control', 'public, max-age=300');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.sendFile(path);
  }
}
