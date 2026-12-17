import { MigrationInterface, QueryRunner } from 'typeorm';

export class PlatformCommissionAndEventRevenue1793300000000 implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('ALTER TABLE user_events ADD COLUMN mentor_revenue numeric(10,2)');
    await queryRunner.query(`
      INSERT INTO platform_settings (key, value) VALUES ('commission_rate', '20')
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('ALTER TABLE user_events DROP COLUMN mentor_revenue');
    // Leave the administrator-editable rate as configured during the rollout.
  }
}
