import { mentorSlug } from './mentor-slug';

describe('mentor permalinks', () => {
  it('uses transliterated names and reserves numeric suffixes for collisions', () => {
    const name = 'Алексей Климовский';
    const base = 'aleksey-klimovskiy';
    expect(mentorSlug(name, new Set())).toBe(base);
    expect(mentorSlug(name, new Set([base, base + '-2']))).toBe(base + '-3');
    expect(mentorSlug(null, new Set())).toBe('nastavnik');
  });
});
