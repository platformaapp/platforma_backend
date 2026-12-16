import { NotFoundException } from '@nestjs/common';
import { Event, EventStatus, EventType } from '../events/entities/event.entity';
import { EventPageService, renderEventPage } from './event-page.service';

const site = 'https://platformaapp.ru';
const slug = 'odisseya-nolana-vsegda-li-geroy-horoshiy-chelovek';
const event = {
  slug, type: EventType.STANDALONE, status: EventStatus.SCHEDULED, category: 'meeting', title: '«Одиссея» Нолана', mentor: { fullName: 'Автор' },
  description: 'О кино', datetimeStart: new Date('2035-01-22T10:00:00Z'), tags: ['кино', 'два слова'],
  ogTitle: 'Превью', coverUrl: '/api/uploads/cinema.png',
} as Event;
const template = '<html><head><title>Service</title><meta name="robots" content="noindex"></head><body><div id="root"></div><script src="/entry.js"></script></body></html>';

describe('Live event pages', () => {
  it('keeps Expo and renders current metadata and hashtag links without JavaScript', () => {
    const html = renderEventPage(template, event, site);
    expect(html).toContain('src="/entry.js"');
    expect(html).toContain('href="' + site + '/events/' + slug + '"');
    expect(html).toContain('property="og:title" content="Превью"');
    expect(html).toContain('/media/preview/cinema.png/cover.jpg');
    expect(html).toContain('#кино</a>');
    expect(html).toContain('/events?tag=' + encodeURIComponent('два слова'));
    expect(html).not.toContain('#meeting');
    expect(html).toContain('"@type":"Event"');
    expect(html).toContain('"startDate":"2035-01-22T10:00:00.000Z"');
    expect(html).toContain('content="index,follow"');
  });

  it('escapes updated text and respects indexing controls', () => {
    const html = renderEventPage(template, { ...event, title: '<script>$&', tags: ['<input>'], noindex: true }, site);
    expect(html).toContain('<h1>&lt;script&gt;$&amp;</h1>');
    expect(html).toContain('#&lt;input&gt;');
    expect(html).toContain('content="noindex,follow"');
    expect(html.match(/<title/g)).toHaveLength(1);
  });

  it('limits both current and previous slugs to public, standalone events', async () => {
    const findOne = jest.fn().mockResolvedValue(null);
    const pages = new EventPageService({ findOne } as any, {} as any);
    await expect(pages.render(slug)).rejects.toBeInstanceOf(NotFoundException);
    const { where } = findOne.mock.calls[0][0];
    expect(where).toHaveLength(2);
    for (const scope of where) {
      expect(scope).toMatchObject({ type: EventType.STANDALONE, isBlocked: false, mentor: { isBlocked: false } });
      expect(scope.status.value).toEqual([EventStatus.SCHEDULED, EventStatus.ACTIVE, EventStatus.ENDED]);
      expect(scope.mentor.deletedAt.type).toBe('isNull');
    }
    findOne.mockResolvedValue(event);
    expect(await pages.render('old-slug')).toEqual({ redirect: '/events/' + slug });
    const id = '00000000-0000-4000-8000-000000000001';
    expect(await pages.render('legacy-' + id)).toEqual({ redirect: '/events/' + slug });
    expect(findOne.mock.calls[2][0].where.id).toBe(id);
  });
  it.each(['pending', 'rejected'] as const)('keeps %s events off the public URL even by UUID', async reviewState => {
    const findOne = jest.fn().mockResolvedValue({ ...event, reviewState });
    const pages = new EventPageService({ findOne } as any, {} as any);
    await expect(pages.render('legacy-00000000-0000-4000-8000-000000000001')).rejects.toBeInstanceOf(NotFoundException);
  });

});
