import { MigrationInterface, QueryRunner } from 'typeorm';
import { mentorSlug } from '../utils/mentor-slug';

export class MentorSlug1793000000000 implements MigrationInterface {
  async up(q: QueryRunner) {
    await q.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS mentor_slug varchar(160)');
    await q.query('CREATE UNIQUE INDEX IF NOT EXISTS uq_mentor_slug ON users (mentor_slug)');
    const users = await q.query(`SELECT id, full_name, mentor_slug FROM users u
      WHERE mentor_slug IS NOT NULL OR EXISTS (
        SELECT 1 FROM tutor_applications a WHERE a.user_id = u.id AND a.status = 'approved'
      ) ORDER BY created_at, id`);
    const used = new Set<string>(users.map(u => u.mentor_slug).filter(Boolean));
    for (const user of users) {
      if (user.mentor_slug) continue;
      const slug = mentorSlug(user.full_name, used);
      await q.query('UPDATE users SET mentor_slug = $1 WHERE id = $2', [slug, user.id]);
      used.add(slug);
    }
  }

  async down(q: QueryRunner) {
    await q.query('ALTER TABLE users DROP COLUMN IF EXISTS mentor_slug');
  }
}
