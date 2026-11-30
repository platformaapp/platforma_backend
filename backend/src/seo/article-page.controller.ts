import { Controller, Get, Header, NotFoundException, Param, Res, ServiceUnavailableException } from '@nestjs/common';
import type { Response } from 'express';
import { ArticlePageService } from './article-page.service';

@Controller('seo/articles')
export class ArticlePageController {
  constructor(private readonly pages: ArticlePageService) {}
  @Get(':slug')
  @Header('Content-Type', 'text/html; charset=utf-8')
  @Header('Cache-Control', 'no-store')
  async render(@Param('slug') slug: string, @Res({ passthrough: true }) response: Response): Promise<string> {
    try { return await this.pages.render(slug); }
    catch (error) {
      if (!(error instanceof NotFoundException || error instanceof ServiceUnavailableException)) throw error;
      response.status(error.getStatus());
      const title = error instanceof NotFoundException ? 'Статья не найдена' : 'Страница временно недоступна';
      return `<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="robots" content="noindex,nofollow"><title>${title}</title></head><body><h1>${title}</h1><a href="/journal">Перейти в журнал</a></body></html>`;
    }
  }
}
