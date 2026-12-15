import { Injectable, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Article } from '../articles/entities/article.entity';

import { esc, plain, publicPreviewImage, loadTemplate, renderPublicPage } from './public-page';
export { publicPreviewImage } from './public-page';

/** Same HTML for people and crawlers; publication changes take effect immediately. */
export function renderArticlePage(template: string, article: Article, site: string): string {
  const canonical = article.canonicalUrl || `${site}/journal/${article.slug}`;
  const title = article.seoTitle || article.title, heading = article.h1 || article.title;
  const description = plain(article.metaDescription || article.excerpt || article.content || article.title).slice(0, 160);
  const image = article.coverUrl ? new URL(article.coverUrl, site).href : null;
  const previewImage = publicPreviewImage(article.coverUrl, site);
  const ogTitle = article.ogTitle || title, ogDescription = article.ogDescription || description;
  const robots = `${article.noindex ? 'noindex' : 'index'},${article.nofollow ? 'nofollow' : 'follow'}`;
  const schema = { '@context': 'https://schema.org', '@type': 'Article', headline: heading, url: canonical,
    ...(image ? { image } : {}), datePublished: article.publishedAt || article.createdAt, dateModified: article.updatedAt,
    ...(article.author ? { author: { '@type': 'Person', name: article.author.fullName } } : {}) };
  const content = `<main id="seo-content" style="position:fixed;inset:0;overflow:auto;background:white;z-index:1;padding:32px;font:18px/1.5 sans-serif"><nav><a href="/journal">Журнал</a></nav><h1>${esc(heading)}</h1>${article.author ? `<p>${esc(article.author.fullName)}</p>` : ''}${image ? `<img src="${esc(image)}" alt="${esc(article.coverAlt || heading)}" style="max-width:100%;height:auto">` : ''}<article>${esc(plain(article.content)).replace(/\n/g, '<br>')}</article></main>`;
  return renderPublicPage(template, { type: 'article', path: '/journal/' + article.slug, title, heading,
    description, canonical, robots, ogTitle, ogDescription, previewImage, coverAlt: article.coverAlt, schema, content });
}

@Injectable()
export class ArticlePageService {
  constructor(@InjectRepository(Article) private readonly articles: Repository<Article>, private readonly config: ConfigService) {}
  async render(slug: string): Promise<string> {
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) throw new NotFoundException();
    const article = await this.articles.findOne({ where: { slug, status: 'published' }, relations: ['author'] });
    if (!article || article.status !== 'published') throw new NotFoundException();
    const site = this.config.get<string>('SITEMAP_SITE_URL', 'https://platformaapp.ru').replace(/\/+$/, '');
    const templateUrl = this.config.get<string>('FRONTEND_ARTICLE_TEMPLATE_URL', 'http://platforma_frontend:8080/article-template');
    return renderArticlePage(await loadTemplate(templateUrl), article, site);
  }
}
