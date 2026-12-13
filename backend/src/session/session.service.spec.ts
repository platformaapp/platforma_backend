import { Logger } from '@nestjs/common';
import { Booking, BookingStatus } from '../student/entities/booking.entity';
import { Slot, SlotStatus } from '../slots/entities/slot.entity';
import { Repository } from 'typeorm';
import { EmailService } from '../notifications/email.service';
import { User } from '../users/user.entity';
import { Session, SessionStatus } from './entities/session.entity';
import { SessionService } from './session.service';

describe('Tutor booking notifications', () => {
  const startTime = new Date(2030, 5, 15, 14, 30);
  const update = jest.fn();
  const findOne = jest.fn();
  const findOneBy = jest.fn();
  const manager = { update, findOneBy };
  const sendSessionBookingEmail = jest.fn();
  const service = new SessionService(
    { sendSessionBookingEmail } as unknown as EmailService,
    { manager: { transaction: (run: (m: typeof manager) => Promise<unknown>) => run(manager) }, findOne } as unknown as Repository<Session>,
    {} as Repository<User>
  );

  beforeEach(() => {
    jest.resetAllMocks();
    findOne.mockResolvedValue({
      status: SessionStatus.CONFIRMED,
      tutor: { email: 'tutor@example.test' },
      student: { fullName: 'Анна' },
      startTime,
    });
  });

  afterEach(() => jest.restoreAllMocks());

  it('notifies only on the first successful payment transition', async () => {
    update.mockResolvedValueOnce({ affected: 1 }).mockResolvedValueOnce({ affected: 0 });
    await Promise.all([
      service.confirmPaidSession('session', 'payment'),
      service.confirmPaidSession('session', 'payment'),
    ]);
    expect(update).toHaveBeenCalledWith(
      Session,
      { id: 'session', status: SessionStatus.PLANNED },
      { status: SessionStatus.CONFIRMED, paymentId: 'payment' }
    );
    expect(update).toHaveBeenCalledWith(
      Booking, { sessionId: 'session', status: BookingStatus.PENDING }, { status: BookingStatus.CONFIRMED }
    );
    expect(sendSessionBookingEmail).toHaveBeenCalledTimes(1);
    expect(sendSessionBookingEmail).toHaveBeenCalledWith('tutor@example.test', 'Анна', startTime);
  });

  it('releases the slot only for a failed pending reservation', async () => {
    update.mockResolvedValue({ affected: 1 });
    findOneBy.mockResolvedValue({ id: 'booking', slotId: 'slot' });
    await service.releaseUnpaidSession('session');
    expect(update).toHaveBeenCalledWith(
      Booking, { id: 'booking', status: BookingStatus.PENDING }, { status: BookingStatus.CANCELLED }
    );
    expect(update).toHaveBeenCalledWith(
      Slot, { id: 'slot', status: SlotStatus.BOOKED }, { status: SlotStatus.FREE }
    );
    expect(sendSessionBookingEmail).not.toHaveBeenCalled();
  });

  it('does not reopen a confirmed or already cancelled session on late failure', async () => {
    update.mockResolvedValue({ affected: 0 });
    await service.releaseUnpaidSession('session');
    expect(update).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith(
      Session, { id: 'session', status: SessionStatus.PLANNED }, { status: SessionStatus.CANCELLED }
    );
    expect(findOneBy).not.toHaveBeenCalled();
  });

  it.each([SessionStatus.CANCELLED, SessionStatus.PLANNED])('skips %s sessions', async status => {
    findOne.mockResolvedValueOnce({ status });
    await service.notifyTutorOfBooking('session');
    expect(sendSessionBookingEmail).not.toHaveBeenCalled();
  });

  it('keeps the confirmation successful when mail fails', async () => {
    const log = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
    update.mockResolvedValue({ affected: 1 });
    sendSessionBookingEmail.mockRejectedValue(new Error('offline'));
    await expect(service.confirmPaidSession('session', 'payment')).resolves.toBeUndefined();
    expect(log).toHaveBeenCalled();
  });
});
