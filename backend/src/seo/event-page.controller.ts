import { Controller, Get, NotFoundException, Param, Res, ServiceUnavailableException } from '@nestjs/common';
import type { Response } from 'express';
import { EventPageService } from './event-page.service';

@Controller('seo/events')
export class EventPageController {
  constructor(private readonly pages: EventPageService) {}

  @Get(':slug')
  async render(@Param('slug') slug: string, @Res() response: Response) {
    response.set('Cache-Control', 'no-store');
    try {
      const page = await this.pages.render(slug);
      if (page.redirect) {
        const query = new URL(response.req.originalUrl, 'http://localhost').search;
        return response.redirect(301, page.redirect + query);
      }
      return response.type('html').send(page.html);
    } catch (error) {
      if (!(error instanceof NotFoundException || error instanceof ServiceUnavailableException)) throw error;
      const title = error instanceof NotFoundException ? 'Событие не найдено' : 'Страница временно недоступна';
      return response.status(error.getStatus()).type('html').send(
        `<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="robots" content="noindex,nofollow"><title>${title}</title></head><body><h1>${title}</h1><a href="/events">Все события</a></body></html>`,
      );
    }
  }
}
