import { ForbiddenException, ConflictException } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { BookingGuard, StudentGuard } from '../auth/guards/student.guard';
import { Slot, SlotStatus } from '../slots/entities/slot.entity';
import { User } from '../users/user.entity';
import { StudentController } from './student.controller';
import { StudentService } from './student.service';

describe('Consultation participants', () => {
  it('shares only consultation routes with tutors', async () => {
    const handlers = StudentController.prototype;
    for (const handler of [handlers.createBooking, handlers.getTutorSlots, handlers.getMyBookings,
      handlers.cancelBooking, handlers.getBookingJoinUrl]) {
      expect(Reflect.getMetadata(GUARDS_METADATA, handler)).toEqual([BookingGuard]);
    }
    for (const handler of [handlers.getProfile, handlers.updateProfile]) {
      expect(Reflect.getMetadata(GUARDS_METADATA, handler)).toEqual([StudentGuard]);
    }
    const request = { headers: { authorization: 'Bearer test' } };
    const context = { switchToHttp: () => ({ getRequest: () => request, getResponse: () => ({}) }) } as any;
    const token = { verifyAsync: async () => ({ sub: 'visitor', role: 'tutor', roles: ['tutor'] }) } as any;
    const auth = { hasCurrentRole: async () => false } as any;
    expect(await new BookingGuard(token, auth).canActivate(context)).toBe(true);
    expect(await new StudentGuard(token, auth).canActivate(context)).toBe(false);
  });

  function setup() {
    const slot = { status: SlotStatus.FREE, id: 'slot', date: '2099-01-02', time: '15:00', price: 500, tutor: { id: 'host', commissionRate: 10 } };
    const visitor = { id: 'visitor', roles: ['tutor'], isBlocked: false };
    const manager = {
      findOne: async (entity: unknown) => entity === Slot ? slot : entity === User ? visitor : null,
      create: (_: unknown, data: object) => data,
      save: async (data: object) => ({ id: 'saved', ...data }),
    };
    const pay = jest.fn().mockResolvedValue({ status: 'success', paymentId: 'payment' });
    const service: StudentService = Object.assign(Object.create(StudentService.prototype), {
      logger: { log: jest.fn() },
      dataSource: { transaction: (work: Function) => work(manager) },
      tutorApplicationRepository: { findOne: async () => ({ status: 'approved' }) },
      paymentsService: { createSessionPayment: pay },
      bookingMapper: { mapToBookingWithSession: (booking: object) => booking },
    });
    return { service, pay, slot, visitor };
  }

  it.each(['student', 'tutor'])('charges a %s as the participant and reserves the slot once', async role => {
    const { service, pay, slot, visitor } = setup();
    visitor.roles = [role];
    const result = await service.createBooking('visitor', slot.id);
    expect(result).toMatchObject({ studentId: 'visitor', tutorId: 'host', paymentInfo: { payment_status: 'success' } });
    expect(pay).toHaveBeenCalledWith('visitor', 'saved', null);
    expect(slot.status).toBe(SlotStatus.BOOKED);
    await expect(service.createBooking('visitor', slot.id)).rejects.toBeInstanceOf(ConflictException);
    expect(pay).toHaveBeenCalledTimes(1);
  });

  it('rejects self-booking and blocked accounts before initiating a payment', async () => {
    const { service, pay, slot, visitor } = setup();
    await expect(service.createBooking('host', slot.id)).rejects.toThrow('your own slot');
    visitor.isBlocked = true;
    await expect(service.createBooking('visitor', slot.id)).rejects.toBeInstanceOf(ForbiddenException);
    expect(pay).not.toHaveBeenCalled();
  });
});
