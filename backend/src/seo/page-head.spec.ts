import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { PageSeoDto, SiteSettingsDto } from '../admin/dto/site-settings.dto';
import { renderPageHead } from './page-head';

const site = 'https://platformaapp.ru';
const entry: PageSeoDto = {
  page: 'events',
  title: 'Встречи & лекции',
  description: 'Друзья "платформы"',
};

describe('Public section previews', () => {
  it('uses escaped search text when social fields are empty', () => {
    const head = renderPageHead({ ...entry, ogTitle: ' ' }, site);
    expect(head).toContain('property="og:title" content="Встречи &amp; лекции"');
    expect(head).toContain('property="og:description" content="Друзья &quot;платформы&quot;"');
    expect(head).not.toContain('og:image');
    expect(head).not.toContain('summary_large_image');
  });

  it('separates social metadata, escapes markup and serves a crawler-friendly cover', () => {
    const head = renderPageHead({
      ...entry, title: '</title><script>', ogTitle: 'События', ogDescription: '<img>',
      ogImage: site + '/api/uploads/cover.png',
    }, site);
    expect(head).not.toContain('<script>');
    expect(head).toContain('property="og:title" content="События"');
    expect(head).toContain('name="twitter:description" content="&lt;img&gt;"');
    expect(head).toContain('property="og:image" content="' + site + '/media/preview/cover.png/cover.jpg"');
    expect(head).toContain('summary_large_image');
  });

  it('only accepts complete, distinct, known pages and HTTP(S) images', () => {
    const check = (pageSeo: unknown) => validateSync(
      plainToInstance(SiteSettingsDto, { pageSeo }), { skipMissingProperties: true },
    );
    expect(check([entry])).toEqual([]);
    expect(check([])).toEqual([]);
    for (const invalid of [
      [null], [[entry]], [entry, entry], [{ page: 'events' }], [{ ...entry, page: 'admin' }],
      [{ ...entry, title: '   ' }], [{ ...entry, ogImage: 'javascript:alert(1)' }],
    ]) expect(check(invalid).length).toBeGreaterThan(0);
  });
});
