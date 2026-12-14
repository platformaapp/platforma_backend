import { slugify } from './slug';

export function mentorSlug(name: string | null, used: Set<string>): string {
  const base = slugify(name || '').slice(0, 120).replace(/-+$/, '') || 'nastavnik';
  let candidate = base;
  for (let n = 2; used.has(candidate); n++) candidate = base + '-' + n;
  return candidate;
}
