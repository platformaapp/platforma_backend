import { MigrationInterface, QueryRunner } from 'typeorm';

export class LinkBookingSession1792700000000 implements MigrationInterface {
  async up(q: QueryRunner): Promise<void> {
    await q.query('ALTER TABLE bookings ADD COLUMN IF NOT EXISTS session_id uuid');
    // Keep cancelled reservations for history, but allow a new booking of the same slot.
    const table = await q.getTable('bookings');
    const unique = table?.uniques.find(u => u.columnNames.length === 1 && u.columnNames[0] === 'slot_id');
    if (unique) await q.dropUniqueConstraint('bookings', unique);
    await q.query(`CREATE UNIQUE INDEX IF NOT EXISTS uq_active_slot_booking
      ON bookings (slot_id) WHERE status <> 'cancelled'`);
    // Older bookings were paired by tutor, student and slot time.
    await q.query(`
      UPDATE bookings b SET session_id = (
        SELECT s.id FROM sessions s JOIN slots t ON t.id = b.slot_id
        WHERE s.tutor_id = b.tutor_id AND s.student_id = b.student_id
          AND s.start_time = t.date + t.time AND s.status <> 'cancelled'
        ORDER BY abs(extract(epoch FROM s.created_at - b.created_at)) LIMIT 1
      ) WHERE b.session_id IS NULL AND b.status <> 'cancelled'
    `);
    await q.query(`
      UPDATE bookings b SET status = 'confirmed'
      WHERE b.status = 'pending' AND EXISTS (
        SELECT 1 FROM payments p WHERE p.session_id = b.session_id AND p.status::text IN ('success','paid')
      )
    `);
  }

  async down(q: QueryRunner): Promise<void> {
    // Fails safely if the old schema cannot represent later rebookings.
    await q.query('ALTER TABLE bookings ADD UNIQUE (slot_id)');
    await q.query('DROP INDEX IF EXISTS uq_active_slot_booking');
    await q.query('ALTER TABLE bookings DROP COLUMN IF EXISTS session_id');
  }
}
