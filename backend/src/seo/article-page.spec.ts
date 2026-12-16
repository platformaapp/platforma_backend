import { runInNewContext } from 'node:vm';
import { Test } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { getRepositoryToken } from '@nestjs/typeorm';
import { INestApplication } from '@nestjs/common';
import { Article } from '../articles/entities/article.entity';
import { ArticlePageController } from './article-page.controller';
import { ArticlePageService, renderArticlePage, publicPreviewImage } from './article-page.service';
import { createServer, Server } from 'node:http';

const template = '<html><head><title>Service</title><meta name="robots" content="noindex"><meta property="og:title" content="Service"><meta name="google-site-verification" content="keep"><style>body{color:black}</style></head><body><div id="root"></div><script src="/_expo/app.js"></script></body></html>';
const article = () => ({ slug: 'new-article', status: 'published', title: 'New article', content: 'Published content', coverUrl: '/api/uploads/cover.jpg', author: { fullName: 'Author' }, createdAt: new Date('2026-01-01'), updatedAt: new Date('2026-01-02') } as Article);

describe('live article HTML over HTTP', () => {
  let app: INestApplication, server: Server, base: string, current: Article | null;
  let templateStatus: number;
  const repository = { findOne: jest.fn() };
  beforeAll(async () => {
    server = createServer((_req, res) => { res.statusCode = templateStatus; res.end(template); });
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    const templateUrl = `http://127.0.0.1:${(server.address() as any).port}/article-template`;
    const module = await Test.createTestingModule({ controllers: [ArticlePageController], providers: [ArticlePageService,
      { provide: getRepositoryToken(Article), useValue: repository },
      { provide: ConfigService, useValue: { get: (key: string, fallback: string) => key === 'FRONTEND_ARTICLE_TEMPLATE_URL' ? templateUrl : fallback } },
    ] }).compile();
    app = module.createNestApplication(); app.setGlobalPrefix('api'); await app.listen(0, '127.0.0.1'); base = await app.getUrl();
  });
  beforeEach(() => { current = article(); templateStatus = 200; repository.findOne.mockImplementation(async () => current); });
  afterAll(async () => { await app.close(); await new Promise<void>(r => server.close(() => r())); });
  it('serves newly published content and the Expo bundle at the clean URL', async () => {
    const response = await fetch(base + '/api/seo/articles/new-article');
    expect(response.status).toBe(200); expect(response.headers.get('content-type')).toContain('text/html');
    expect(response.headers.get('cache-control')).toBe('no-store');
    const html = await response.text();
    expect(html).toContain('https://platformaapp.ru/journal/new-article'); expect(html).toContain('Published content');
    expect(html).toContain('src="/_expo/app.js"'); expect(html).toContain('content="keep"');
    expect(html.indexOf('property="og:image"')).toBeLessThan(html.indexOf('<style>'));
    expect(html.indexOf('id="seo-boot"')).toBeLessThan(html.indexOf('id="seo-content"'));
    expect(html).toContain('html[data-platforma-js] #seo-content{display:none}');
    expect(repository.findOne).toHaveBeenCalledWith({ where: { slug: 'new-article', status: 'published' }, relations: ['author'] });
  });
  it('shows the fallback only when the Expo script fails', async () => {
    const html = await (await fetch(base + '/api/seo/articles/new-article')).text();
    const documentElement = { setAttribute: jest.fn(), removeAttribute: jest.fn() };
    const window = { addEventListener: jest.fn() };
    runInNewContext(html.match(/<script id="seo-boot">(.+?)<\/script>/)![1], { document: { documentElement }, window });
    const onError = window.addEventListener.mock.calls[0][1];
    onError({ target: { tagName: 'SCRIPT', getAttribute: () => 'https://mc.yandex.ru/metrika/tag.js' } });
    expect(documentElement.removeAttribute).not.toHaveBeenCalled();
    onError({ target: { tagName: 'SCRIPT', getAttribute: () => '/_expo/app.js' } });
    expect(documentElement.removeAttribute).toHaveBeenCalledWith('data-platforma-js');
  });
  it('reflects metadata and cover edits on the next request without any export', async () => {
    await fetch(base + '/api/seo/articles/new-article');
    Object.assign(current!, { ogTitle: 'Updated preview', coverUrl: '/api/uploads/updated.jpg' });
    const html = await (await fetch(base + '/api/seo/articles/new-article')).text();
    expect(html).toContain('content="Updated preview"'); expect(html).toContain('/media/preview/updated.jpg/cover.jpg'); expect(html).toContain('src="https://platformaapp.ru/api/uploads/updated.jpg"');
  });
  it('returns 404 for drafts and deleted articles instead of the homepage', async () => {
    current!.status = 'pending_review';
    const draft = await fetch(base + '/api/seo/articles/new-article');
    expect(draft.status).toBe(404); expect(draft.headers.get('content-type')).toContain('text/html');
    expect(await draft.text()).toContain('noindex,nofollow');
    current = null; expect((await fetch(base + '/api/seo/articles/new-article')).status).toBe(404);
  });
  it('returns 503 when the frontend template is unavailable', async () => {
    templateStatus = 404; expect((await fetch(base + '/api/seo/articles/new-article')).status).toBe(503);
  });
  it('retains canonical and indexing controls and escapes editorial text', () => {
    const a = Object.assign(article(), { title: '<script>alert(1)</script>$&', content: '<img src=x onerror=alert(1)>text', noindex: true, nofollow: true, canonicalUrl: 'https://platformaapp.ru/journal/original' });
    const html = renderArticlePage(template, a, 'https://platformaapp.ru');
    expect(html).toContain('content="noindex,nofollow"'); expect(html).toContain('href="https://platformaapp.ru/journal/original"');
    expect(html).not.toContain('<script>alert(1)</script>'); expect(html).not.toContain('onerror=alert(1)');
    expect(html).toContain('\\u003cscript>'); expect((html.match(/property="og:title"/g) || []).length).toBe(1);
    expect((html.match(/name="robots"/g) || []).length).toBe(1);
  });
});

describe('public preview image addresses', () => {
  it('maps same-site uploads while retaining external image providers', () => {
    const site = 'https://platformaapp.ru';
    expect(publicPreviewImage('/api/uploads/cover.jpg', site)).toBe(site + '/media/preview/cover.jpg/cover.jpg');
    expect(publicPreviewImage(site + '/api/uploads/cover.jpg', site)).toBe(site + '/media/preview/cover.jpg/cover.jpg');
    expect(publicPreviewImage('https://external.test/api/uploads/cover.jpg', site)).toBe('https://external.test/api/uploads/cover.jpg');
    expect(publicPreviewImage(null, site)).toBeNull();
  });
});
