import { isPublicEvent } from '../events/event-publication';
import { Injectable, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, Raw, Repository } from 'typeorm';
import { Event, EventStatus, EventType } from '../events/entities/event.entity';
import { EVENT_UUID_SUFFIX } from '../utils/event-slug';
import { esc, loadTemplate, plain, publicPreviewImage, renderPublicPage } from './public-page';

export function renderEventPage(template: string, event: Event, site: string): string {
  const path = '/events/' + event.slug;
  const canonical = event.canonicalUrl || site + path;
  const title = event.metaTitle || event.title;
  const description = (plain(event.metaDescription || event.description) || event.title).slice(0, 160);
  const image = event.coverUrl ? new URL(event.coverUrl, site).href : null;
  const previewImage = publicPreviewImage(event.ogImage || event.coverUrl, site);
  const date = event.datetimeStart?.toISOString();
  const tags = (event.tags || []).map(tag =>
    `<a href="/events?tag=${encodeURIComponent(tag)}">#${esc(tag)}</a>`).join(' ');
  const content = [
    '<main id="seo-content" style="position:fixed;inset:0;overflow:auto;background:white;z-index:1;padding:32px;font:18px/1.5 sans-serif">',
    `<h1>${esc(event.title)}</h1><nav><a href="/events">События</a></nav>`,
    image ? `<img src="${esc(image)}" alt="${esc(event.coverAlt || event.title)}" style="max-width:100%;height:auto">` : '',
    date ? `<p><time datetime="${date}">${date}</time></p>` : '',
    `<p>Наставник: ${esc(event.mentor.fullName)}${event.mentor.bio ? ' — ' + esc(plain(event.mentor.bio)) : ''}</p>`,
    `<p>${esc(plain(event.description)).replace(/\n/g, '<br>')}</p>`,
    tags ? `<nav>${tags}</nav>` : '', '</main>',
  ].join('');
  const schema = {
    '@context': 'https://schema.org', '@type': 'Event', name: event.title, url: canonical,
    description: plain(event.description), startDate: date, endDate: event.datetimeEnd,
    datePublished: event.publishedAt || event.createdAt, dateModified: event.updatedAt,
    eventAttendanceMode: 'https://schema.org/OnlineEventAttendanceMode',
    location: { '@type': 'VirtualLocation', url: site + path },
    organizer: { '@type': 'Person', name: event.mentor.fullName },
    ...(image ? { image } : {}),
  };
  return renderPublicPage(template, {
    type: 'website', title, heading: event.title, description, canonical, path, content, schema,
    robots: `${event.noindex ? 'noindex' : 'index'},${event.nofollow ? 'nofollow' : 'follow'}`,
    ogTitle: event.ogTitle || title, ogDescription: event.ogDescription || description,
    previewImage, coverAlt: event.coverAlt,
  });
}

@Injectable()
export class EventPageService {
  constructor(@InjectRepository(Event) private readonly events: Repository<Event>, private readonly config: ConfigService) {}

  async render(slug: string) {
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) throw new NotFoundException();
    const id = slug.match(EVENT_UUID_SUFFIX)?.[0];
    const visible = {
      type: EventType.STANDALONE, isBlocked: false,
      status: In([EventStatus.SCHEDULED, EventStatus.ACTIVE, EventStatus.ENDED]),
      mentor: { isBlocked: false, deletedAt: IsNull() },
    };
    const event = await this.events.findOne({
      where: id ? { ...visible, id } : [
        { ...visible, slug },
        { ...visible, slugAliases: Raw(column => `:slug = ANY(${column})`, { slug }) },
      ],
      relations: ['mentor'], loadEagerRelations: false,
    });
    if (!event?.mentor || !event.slug || !isPublicEvent(event)) throw new NotFoundException();
    if (event.slug !== slug) return { redirect: '/events/' + encodeURIComponent(event.slug) };
    const site = this.config.get<string>('SITEMAP_SITE_URL', 'https://platformaapp.ru').replace(/\/+$/, '');
    const url = this.config.get<string>('FRONTEND_EVENT_TEMPLATE_URL', 'http://platforma_frontend:8080/event-template');
    return { html: renderEventPage(await loadTemplate(url), event, site) };
  }
}
