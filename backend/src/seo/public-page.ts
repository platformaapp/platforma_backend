import { ServiceUnavailableException } from '@nestjs/common';

export const esc = (value: unknown) => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
export const plain = (value: string) => String(value || '').replace(/<[^>]*>/g, '').replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/[#*_]/g, '').trim();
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

export async function loadTemplate(templateUrl: string): Promise<string> {
  let template: string;
  try {
    const response = await fetch(templateUrl, { signal: AbortSignal.timeout(5000) });
    if (!response.ok) throw new Error('Template response failed');
    template = await response.text();
    if (!/<head\b/i.test(template) || !/id=["']root["']/.test(template) || !/<\/body>/i.test(template)) throw new Error('Invalid template');
  } catch { throw new ServiceUnavailableException('Frontend template unavailable'); }
  return template;
}

type PublicPage = {
  type: 'article' | 'website';
  title: string;
  heading: string;
  description: string;
  canonical: string;
  robots: string;
  ogTitle: string;
  ogDescription: string;
  previewImage: string | null;
  coverAlt?: string | null;
  schema: Record<string, unknown>;
  path: string;
  content: string;
};

export function renderPublicPage(template: string, page: PublicPage): string {
  const { type, title, heading, description, canonical, robots, ogTitle, ogDescription,
    previewImage, coverAlt, schema, path, content } = page;
  let html = template.replace(/<title\b[^>]*>[\s\S]*?<\/title>/gi, '')
    .replace(/<meta\b[^>]*(?:charset\s*=|name=["'](?:description|robots|twitter:[^"']*)["']|property=["']og:[^"']*["'])[^>]*>/gi, '')
    .replace(/<link\b[^>]*rel=["']canonical["'][^>]*>/gi, '')
    .replace(/<script\b[^>]*type=["']application\/ld\+json["'][^>]*>[\s\S]*?<\/script>/gi, '');
  const head = '<meta charset="utf-8">' + `<title data-rh="true">${esc(title)}</title>` + meta('description', description)
    + `<link data-rh="true" rel="canonical" href="${esc(canonical)}">` + meta('robots', robots)
    + meta('og:type',type,true) + meta('og:site_name','p(34)',true) + meta('og:url',canonical,true)
    + meta('og:title',ogTitle,true) + meta('og:description',ogDescription,true)
    + meta('twitter:card',previewImage ? 'summary_large_image' : 'summary') + meta('twitter:title',ogTitle) + meta('twitter:description',ogDescription)
    + (previewImage ? meta('og:image',previewImage,true) + meta('og:image:secure_url',previewImage,true) + meta('og:image:alt',coverAlt || heading,true) + meta('twitter:image',previewImage) : '')
    + `<script type="application/ld+json">${json(schema)}</script>`;
  // Hide only the fallback when JS runs; Expo already gates the app on fonts.
  // Without JS, the page remains visible and accessible.
  // A blocked analytics script must never uncover the plain HTML while Expo loads.
  const bootstrap = `<style id="seo-boot-style">html[data-platforma-js] #seo-content{display:none}</style><script id="seo-boot">document.documentElement.setAttribute('data-platforma-js','');window.addEventListener('error',function(e){var target=e.target;if(target&&target.tagName==='SCRIPT'&&(target.getAttribute('src')||'').startsWith('/_expo/'))document.documentElement.removeAttribute('data-platforma-js');},true);</script>`;
  html = html.replace(/<head\b[^>]*>/i, opening => opening + head + bootstrap);
  const cleanup = `<script>(function(){var heading=${json(heading)}.replace(/\\s+/g,' ').trim();function ready(){var root=document.getElementById('root'),fallback=document.getElementById('seo-content');if(!root||!fallback)return;var text=root.textContent.replace(/\\s+/g,' ').trim();if(location.pathname.replace(/\\/$/,'')!==${json(path)}||(text.includes(heading)&&!root.querySelector('[role="progressbar"]')&&!/Failed to fetch|Не удалось|Ошибка загрузки/i.test(text))){fallback.remove();observer.disconnect();}}var observer=new MutationObserver(ready);observer.observe(document.documentElement,{childList:true,subtree:true});ready();})();</script>`;
  return html.replace(/<body\b[^>]*>/i, opening => opening + content).replace('</body>', () => cleanup + '</body>');
}
