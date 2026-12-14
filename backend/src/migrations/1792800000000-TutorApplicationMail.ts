import { MigrationInterface, QueryRunner } from 'typeorm';

export class TutorApplicationMail1792800000000 implements MigrationInterface {
  async up(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE tutor_applications
      ADD COLUMN IF NOT EXISTS notification_due_at timestamptz,
      ADD COLUMN IF NOT EXISTS notification_attempts integer NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS notification_accepted_at timestamptz`);
  }

  async down(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE tutor_applications
      DROP COLUMN notification_due_at,
      DROP COLUMN notification_attempts,
      DROP COLUMN notification_accepted_at`);
  }
}
