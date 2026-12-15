import { ForbiddenException } from '@nestjs/common';
import { EventsService } from './events.service';
import { EventCategory, EventStatus, EventType } from './entities/event.entity';
import { toEventResponseDto } from '../utils/helper';

describe('editing event format and tags', () => {
  let service: EventsService;
  let event: any;
  let save: jest.Mock;
  beforeEach(() => {
    event = { id: 'event-id', mentorId: 'mentor-id', title: 'Событие', description: '', type: EventType.STANDALONE, status: EventStatus.SCHEDULED, category: EventCategory.LECTURE, tags: ['кино'], datetimeStart: new Date(Date.now() + 86400000), datetimeEnd: new Date(Date.now() + 90000000), price: 0, userEvents: [], videoRoom: null, createdAt: new Date(), updatedAt: new Date() };
    save = jest.fn().mockImplementation(async value => value);
    service = Object.assign(Object.create(EventsService.prototype), {
      eventsRepository: { findOne: jest.fn().mockResolvedValue(event), save },
      userEventRepository: { count: jest.fn().mockResolvedValue(0) },
    });
  });
  it('persists both metadata fields and includes them in the API response', async () => {
    const updated = await service.updateEvent(event.id, { category: EventCategory.MEETING, tags: ['город', 'кино'] }, event.mentorId);
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ category: EventCategory.MEETING, tags: ['город', 'кино'] }));
    expect(toEventResponseDto(updated)).toEqual(expect.objectContaining({ category: 'meeting', tags: ['город', 'кино'] }));
  });
  it('clears all tags when an empty array is submitted', async () => {
    await service.updateEvent(event.id, { tags: [] }, event.mentorId);
    expect(event.tags).toEqual([]);
    expect(event.category).toBe(EventCategory.LECTURE);
  });
  it('preserves omitted metadata during other edits', async () => {
    await service.updateEvent(event.id, { description: 'Новое описание' }, event.mentorId);
    expect(event.tags).toEqual(['кино']);
    expect(event.category).toBe(EventCategory.LECTURE);
  });
  it('allows format and tags to change when registrations are already paid', async () => {
    (service as any).userEventRepository.count.mockResolvedValue(2);
    await service.updateEvent(event.id, { category: EventCategory.MEETING, tags: ['город'] }, event.mentorId);
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ category: 'meeting', tags: ['город'] }));
  });
  it('keeps paid event terms locked', async () => {
    (service as any).userEventRepository.count.mockResolvedValue(2);
    await expect(service.updateEvent(event.id, { price: 200 }, event.mentorId)).rejects.toThrow('оплаченные');
    expect(save).not.toHaveBeenCalled();
  });
  it('still requires the event owner', async () => {
    await expect(service.updateEvent(event.id, { tags: ['город'] }, 'another-mentor')).rejects.toBeInstanceOf(ForbiddenException);
    expect(save).not.toHaveBeenCalled();
  });
});

it('filters sections and hashtags before paginating by descending start date, even for an empty feed', async () => {
  const qb: any = { getManyAndCount: jest.fn().mockResolvedValue([[], 0]) };
  for (const method of ['where', 'andWhere', 'leftJoinAndSelect', 'orderBy', 'addOrderBy', 'skip', 'take']) {
    qb[method] = jest.fn(() => qb);
  }
  const service: EventsService = Object.assign(Object.create(EventsService.prototype), {
    eventsRepository: { createQueryBuilder: () => qb },
  });
  const feed = await service.getEventsFeed({
    page: 2, limit: 20, category: EventCategory.MEETING, tag: 'кино', include_past: false,
  }, 'viewer');
  expect(feed.items).toEqual([]);
  expect(qb.andWhere).toHaveBeenCalledWith('event.category = :category', { category: 'meeting' });
  expect(qb.andWhere).toHaveBeenCalledWith(':tag = ANY(event.tags)', { tag: 'кино' });
  expect(qb.orderBy).toHaveBeenCalledWith('event.datetimeStart', 'DESC', 'NULLS LAST');
  expect(qb.addOrderBy).toHaveBeenCalledWith('event.id', 'ASC');
  expect(qb.skip).toHaveBeenCalledWith(20);
});
