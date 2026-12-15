import type { PageSeoDto } from '../admin/dto/site-settings.dto';
import { publicPreviewImage } from './article-page.service';

const escapeHtml = (text: string) => text.replace(/[&<>"']/g, c =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

export function renderPageHead(entry: PageSeoDto, site: string): string {
  const title = entry.title.trim();
  const description = entry.description.trim();
  const ogTitle = entry.ogTitle?.trim() || title;
  const ogDescription = entry.ogDescription?.trim() || description;
  const image = entry.ogImage ? publicPreviewImage(entry.ogImage, site) : null;
  const meta = (key: string, value: string) =>
    `<meta data-rh="true" ${key.startsWith('og:') ? 'property' : 'name'}="${key}" content="${escapeHtml(value)}">`;
  return [
    `<title data-rh="true">${escapeHtml(title)}</title>`,
    meta('description', description),
    meta('og:title', ogTitle),
    meta('og:description', ogDescription),
    meta('twitter:card', image ? 'summary_large_image' : 'summary'),
    meta('twitter:title', ogTitle),
    meta('twitter:description', ogDescription),
    ...(image ? [meta('og:image', image), meta('twitter:image', image)] : []),
  ].join('');
}
