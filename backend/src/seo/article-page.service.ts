import { Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Article } from '../articles/entities/article.entity';

const esc = (value: unknown) => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const plain = (value: string) => String(value || '').replace(/<[^>]*>/g, '').replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/[#*_]/g, '').trim();
const json = (value: unknown) => JSON.stringify(value).replace(/</g, '\\u003c');
const meta = (key: string, value: unknown, property = false) => `<meta data-rh="true" ${property ? 'property' : 'name'}="${key}" content="${esc(value)}">`;

export function publicPreviewImage(value: string, site: string): string | null {
  if (!value) return null;
  const url = new URL(value, site);
  if (url.origin === new URL(site).origin && url.pathname.startsWith('/api/uploads/')) {
    const filename = url.pathname.slice('/api/uploads/'.length);
    url.pathname = `/media/preview/${filename}/cover.jpg`;
  }
  return url.href;
}

/** Same HTML for people and crawlers; publication changes take effect immediately. */
export function renderArticlePage(template: string, article: Article, site: string): string {
  const canonical = article.canonicalUrl || `${site}/journal/${article.slug}`;
  const title = article.seoTitle || article.title, heading = article.h1 || article.title;
  const description = plain(article.metaDescription || article.excerpt || article.content || article.title).slice(0, 160);
  const image = article.coverUrl ? new URL(article.coverUrl, site).href : null;
  const previewImage = publicPreviewImage(article.coverUrl, site);
  const ogTitle = article.ogTitle || title, ogDescription = article.ogDescription || description;
  const robots = `${article.noindex ? 'noindex' : 'index'},${article.nofollow ? 'nofollow' : 'follow'}`;
  let html = template.replace(/<title\b[^>]*>[\s\S]*?<\/title>/gi, '')
    .replace(/<meta\b[^>]*(?:charset\s*=|name=["'](?:description|robots|twitter:[^"']*)["']|property=["']og:[^"']*["'])[^>]*>/gi, '')
    .replace(/<link\b[^>]*rel=["']canonical["'][^>]*>/gi, '')
    .replace(/<script\b[^>]*type=["']application\/ld\+json["'][^>]*>[\s\S]*?<\/script>/gi, '');
  const schema = { '@context': 'https://schema.org', '@type': 'Article', headline: heading, url: canonical,
    ...(image ? { image } : {}), datePublished: article.publishedAt || article.createdAt, dateModified: article.updatedAt,
    ...(article.author ? { author: { '@type': 'Person', name: article.author.fullName } } : {}) };
  const head = '<meta charset="utf-8">' + `<title data-rh="true">${esc(title)}</title>` + meta('description', description)
    + `<link data-rh="true" rel="canonical" href="${esc(canonical)}">` + meta('robots', robots)
    + meta('og:type','article',true) + meta('og:site_name','p(34)',true) + meta('og:url',canonical,true)
    + meta('og:title',ogTitle,true) + meta('og:description',ogDescription,true)
    + meta('twitter:card',image ? 'summary_large_image' : 'summary') + meta('twitter:title',ogTitle) + meta('twitter:description',ogDescription)
    + (previewImage ? meta('og:image',previewImage,true) + meta('og:image:secure_url',previewImage,true) + meta('og:image:alt',article.coverAlt || heading,true) + meta('twitter:image',previewImage) : '')
    + `<script type="application/ld+json">${json(schema)}</script>`;
  // Hide only the fallback when JS runs; Expo already gates the app on fonts.
  // Without JS, the complete article remains visible and accessible.
  const bootstrap = `<style id="seo-boot-style">html[data-platforma-js] #seo-content{display:none}</style><script id="seo-boot">document.documentElement.setAttribute('data-platforma-js','');window.addEventListener('error',function(e){if(e.target&&e.target.tagName==='SCRIPT')document.documentElement.removeAttribute('data-platforma-js');},true);</script>`;
  html = html.replace(/<head\b[^>]*>/i, opening => opening + head + bootstrap);
  const content = `<main id="seo-content" style="position:fixed;inset:0;overflow:auto;background:white;z-index:1;padding:32px;font:18px/1.5 sans-serif"><nav><a href="/journal">Журнал</a></nav><h1>${esc(heading)}</h1>${article.author ? `<p>${esc(article.author.fullName)}</p>` : ''}${image ? `<img src="${esc(image)}" alt="${esc(article.coverAlt || heading)}" style="max-width:100%;height:auto">` : ''}<article>${esc(plain(article.content)).replace(/\n/g, '<br>')}</article></main>`;
  const cleanup = `<script>(function(){var heading=${json(heading)}.replace(/\\s+/g,' ').trim();function ready(){var root=document.getElementById('root'),fallback=document.getElementById('seo-content');if(!root||!fallback)return;var text=root.textContent.replace(/\\s+/g,' ').trim();if(location.pathname.replace(/\\/$/,'')!==${json('/journal/' + article.slug)}||(text.includes(heading)&&!root.querySelector('[role="progressbar"]')&&!/Failed to fetch|Не удалось|Ошибка загрузки/i.test(text))){fallback.remove();observer.disconnect();}}var observer=new MutationObserver(ready);observer.observe(document.documentElement,{childList:true,subtree:true});ready();})();</script>`;
  return html.replace(/<body\b[^>]*>/i, opening => opening + content).replace('</body>', () => cleanup + '</body>');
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
    let template: string;
    try {
      const response = await fetch(templateUrl, { signal: AbortSignal.timeout(5000) });
      if (!response.ok) throw new Error('Template response failed');
      template = await response.text();
      if (!/<head\b/i.test(template) || !/id=["']root["']/.test(template) || !/<\/body>/i.test(template)) throw new Error('Invalid template');
    } catch { throw new ServiceUnavailableException('Frontend article template unavailable'); }
    return renderArticlePage(template, article, site);
  }
}
