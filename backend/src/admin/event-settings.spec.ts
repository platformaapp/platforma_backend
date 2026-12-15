import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { AdminService } from './admin.service';
import { UpdateEventSeoDto } from './dto/update-event-seo.dto';

describe('Event section and hashtags in the admin editor', () => {
  const notice = jest.fn();
  const event = { id: 'event', title: 'Кино', category: 'lecture', tags: ['город'], mentor: { email: 'test@example.test' } };
  const service: AdminService = Object.assign(Object.create(AdminService.prototype), {
    eventsRepository: { findOne: async () => event, save: async value => value },
    emailService: { sendAccountNotice: notice },
  });

  it('persists section, tags and SEO together and retains them on subsequent SEO edits', async () => {
    const dto = plainToInstance(UpdateEventSeoDto, {
      category: 'meeting', tags: [' #кино ', 'кино', '#авторский тег'], og_title: 'Карточка',
    });
    expect(validateSync(dto)).toEqual([]);
    const saved = await service.updateEventSeo(event.id, dto);
    expect(saved).toMatchObject({ category: 'meeting', tags: ['кино', 'авторский тег'], og_title: 'Карточка' });
    expect(await service.updateEventSeo(event.id, { meta_title: 'Поиск' })).toMatchObject({
      category: 'meeting', tags: saved.tags, meta_title: 'Поиск',
    });
    expect(notice).toHaveBeenCalledTimes(1);
    expect(await service.updateEventSeo(event.id, { category: null, tags: [] }))
      .toMatchObject({ category: null, tags: [] });
  });

  it('does not treat a free-form hashtag as a section', () => {
    expect(validateSync(plainToInstance(UpdateEventSeoDto, { category: '#кино' }))).not.toHaveLength(0);
  });
});
