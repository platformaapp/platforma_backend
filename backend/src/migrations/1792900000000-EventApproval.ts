import { MigrationInterface, QueryRunner } from 'typeorm';

export class EventApproval1792900000000 implements MigrationInterface {
  async up(q: QueryRunner): Promise<void> {
    await q.query('ALTER TABLE events ADD COLUMN IF NOT EXISTS approved_at timestamptz');
  }

  async down(q: QueryRunner): Promise<void> {
    await q.query('ALTER TABLE events DROP COLUMN IF EXISTS approved_at');
  }
}
