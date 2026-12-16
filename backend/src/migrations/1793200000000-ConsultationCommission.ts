import { MigrationInterface, QueryRunner } from 'typeorm';

export class ConsultationCommission1793200000000 implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('ALTER TABLE sessions ADD COLUMN platform_fee numeric(10,2) NOT NULL DEFAULT 0');
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('ALTER TABLE sessions DROP COLUMN platform_fee');
  }
}
