import { consultationCommissionRate, consultationFee, CONSULTATION_COMMISSION_MINIMUM } from '../payments/consultation-fee';
import { slotStart } from '../slots/slot-time';
import { SessionService } from '../session/session.service';
import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ConflictException,
  Logger,
  ForbiddenException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { ConfigService } from '@nestjs/config';
import { Repository, DataSource, MoreThanOrEqual, Not } from 'typeorm';
import { Booking, BookingStatus } from './entities/booking.entity';
import { Slot, SlotStatus } from '../slots/entities/slot.entity';
import { User } from '../users/user.entity';
import { BookingDetails } from 'src/utils/types';
import { BookingMapper } from 'src/mapper/booking.mapper';
import { Session, SessionStatus } from '../session/entities/session.entity';
import { UpdateStudentProfileDto } from './dto/update-student-profile.dto';
import { Payment, PaymentStatus } from '../payments/entities/payment.entity';
import { TutorApplication } from '../admin/entities/tutor-application.entity';
import { PaymentsService } from '../payments/payments.service';

const REFUND_WINDOW_HOURS = 24;

@Injectable()
export class StudentService {
  private readonly logger = new Logger(StudentService.name);

  constructor(
    private readonly sessionService: SessionService,
    @InjectRepository(Booking)
    private readonly bookingRepository: Repository<Booking>,

    @InjectRepository(User)
    private readonly userRepository: Repository<User>,

    @InjectRepository(Payment)
    private readonly paymentRepository: Repository<Payment>,

    @InjectRepository(TutorApplication)
    private readonly tutorApplicationRepository: Repository<TutorApplication>,

    private readonly dataSource: DataSource,
    private readonly bookingMapper: BookingMapper,
    private readonly paymentsService: PaymentsService,
    private readonly configService: ConfigService
  ) {}

  async createBooking(
    studentId: string,
    slotId: string,
    paymentMethodId?: string
  ): Promise<BookingDetails> {
    this.logger.log(`Creating a booking: studentId=${studentId}, slotId=${slotId}`);

    // --- DB transaction: booking + session only, no external calls ---
    const { savedBooking, slot, student, savedSession, isFree } =
      await this.dataSource.transaction(async (manager) => {
        // Serialize competing reservations before reading the slot and its tutor.
        await manager.findOne(Slot, { where: { id: slotId }, lock: { mode: 'pessimistic_write' } });
        const slot = await manager.findOne(Slot, {
          where: { id: slotId },
          relations: ['tutor'],
        });

        if (!slot) throw new NotFoundException('Slot not found');

        if (slot.status !== SlotStatus.FREE)
          throw new ConflictException('The slot is already taken');

        if (slot.tutor.id === studentId)
          throw new BadRequestException('You cannot book your own slot');

        const tutorApplication = await this.tutorApplicationRepository.findOne({
          where: { userId: slot.tutor.id },
          order: { createdAt: 'DESC' },
        });

        if (!tutorApplication || tutorApplication.status !== 'approved')
          throw new ForbiddenException('Этот наставник ещё не прошёл верификацию');

        const slotDateTime = slotStart(slot.date, slot.time);
        if (slotDateTime < new Date())
          throw new BadRequestException('You cannot reserve a past slot.');

        const student = await manager.findOne(User, { where: { id: studentId } });
        if (!student || student.isBlocked || student.deletedAt ||
            !student.roles?.some(role => role === 'student' || role === 'tutor'))
          throw new ForbiddenException('Запись на консультацию недоступна для этого аккаунта');

        const existingBooking = await manager.findOne(Booking, { where: { slotId, status: Not(BookingStatus.CANCELLED) } });
        if (existingBooking) throw new ConflictException('This slot is already booked');

        slot.status = SlotStatus.BOOKED;
        await manager.save(slot);

        const price = Number(slot.price);
        const platformFee = price < CONSULTATION_COMMISSION_MINIMUM ? 0 :
          consultationFee(price, await consultationCommissionRate(manager, slot.tutor.commissionRate));
        const savedSession = await manager.save(
          manager.create(Session, {
            tutorId: slot.tutor.id,
            studentId,
            startTime: slotDateTime,
            endTime: new Date(slotDateTime.getTime() + 60 * 60000),
            price: slot.price,
            platformFee,
            status: SessionStatus.PLANNED,
          })
        );

        const isFree = Number(slot.price) <= 0;
        const savedBooking = await manager.save(
          manager.create(Booking, {
            slotId: slot.id,
            tutorId: slot.tutor.id,
            studentId: student.id,
            sessionId: savedSession.id,
            status: isFree ? BookingStatus.CONFIRMED : BookingStatus.PENDING,
          })
        );

        if (isFree) {
          await manager.save(
            manager.create(Payment, {
              userId: studentId,
              tutorId: slot.tutor.id,
              sessionId: savedSession.id,
              amount: 0,
              currency: 'RUB',
              status: PaymentStatus.SUCCESS,
              paidAt: new Date(),
            })
          );
          savedSession.status = SessionStatus.CONFIRMED;
          await manager.update(Session, savedSession.id, { status: SessionStatus.CONFIRMED });
          this.logger.log(`Free session ${savedSession.id} confirmed automatically`);
        }

        this.logger.log(`Booking ${savedBooking.id} and session ${savedSession.id} created`);
        return { savedBooking, slot, student, savedSession, isFree };
      });

    // --- Payment initiation (outside transaction to avoid holding DB connection) ---
    let paymentInfo: BookingDetails['paymentInfo'];

    if (isFree) {
      await this.sessionService.notifyBookingConfirmed(savedSession.id);
      paymentInfo = { payment_status: 'not_required' };
    } else {
      try {
        const paymentResult = await this.paymentsService.createSessionPayment(
          studentId,
          savedSession.id,
          paymentMethodId ?? null
        );
        paymentInfo = {
          payment_status: paymentResult.status,
          payment_id: paymentResult.paymentId,
          confirmation_url: paymentResult.redirectUrl,
          yookassa_payment_id: paymentResult.yookassaPaymentId,
          error_message: paymentResult.errorMessage,
        };
        if (paymentResult.status === PaymentStatus.FAILED) {
          savedBooking.status = BookingStatus.CANCELLED;
          savedSession.status = SessionStatus.CANCELLED;
        }
        if (paymentResult.status === PaymentStatus.SUCCESS) {
          savedSession.status = SessionStatus.CONFIRMED;
          savedBooking.status = BookingStatus.CONFIRMED;
        }
        this.logger.log(`Payment initiated for session ${savedSession.id}: ${paymentResult.status}`);
      } catch (err) {
        this.logger.error(`Payment initiation failed for session ${savedSession.id}: ${(err as Error).message}`);
        await this.sessionService.releaseUnpaidSession(savedSession.id);
        throw new BadRequestException('Не удалось начать оплату. Повторите попытку.');
      }
    }

    return {
      ...this.bookingMapper.mapToBookingWithSession(
        savedBooking,
        slot,
        student,
        slot.tutor,
        savedSession
      ),
      paymentInfo,
    };
  }

  async getStudentBookings(studentId: string): Promise<BookingDetails[]> {
    const bookings = await this.bookingRepository.find({
      where: { studentId },
      relations: ['slot', 'slot.tutor', 'student', 'tutor'],
      order: { createdAt: 'DESC' },
    });

    return this.bookingMapper.withPayments(bookings, this.paymentRepository, studentId);
  }

  async cancelBooking(studentId: string, bookingId: string): Promise<BookingDetails> {
    this.logger.log(`Cancellation of booking: studentId=${studentId}, bookingId=${bookingId}`);

    // Phase 1: validate and fetch all needed data outside the transaction
    const booking = await this.dataSource.getRepository(Booking).findOne({
      where: { id: bookingId },
      relations: ['slot'],
    });

    if (!booking) throw new NotFoundException('Booking not found');
    if (booking.studentId !== studentId) {
      throw new ForbiddenException("You can not cancel someone else's booking");
    }
    if (booking.status === BookingStatus.CANCELLED) {
      throw new BadRequestException('Booking has already been cancelled.');
    }

    const slot = await this.dataSource.getRepository(Slot).findOne({
      where: { id: booking.slotId },
    });

    if (!slot) throw new NotFoundException('Slot not found');

    const slotDateTime = slotStart(slot.date, slot.time);
    const now = new Date();

    if (slotDateTime < now) {
      throw new BadRequestException('It is not possible to cancel a past session');
    }

    // Find the associated session to determine refund eligibility
    const session = await this.dataSource.getRepository(Session).findOne({
      where: booking.sessionId ? { id: booking.sessionId } : { tutorId: booking.tutorId, studentId, startTime: slotDateTime },
    });

    if (booking.status === BookingStatus.PENDING && session?.status === SessionStatus.PLANNED) {
      const pending = await this.paymentRepository.findOneBy({ sessionId: session.id });
      if (!pending || [PaymentStatus.PENDING, PaymentStatus.PROCESSING].includes(pending.status)) {
        throw new ConflictException('Дождитесь завершения оплаты или отмените платёж в ЮKassa');
      }
    }

    const hoursUntilSession = (slotDateTime.getTime() - now.getTime()) / 3_600_000;
    const isRefundable = hoursUntilSession >= REFUND_WINDOW_HOURS;

    // Phase 2: DB changes in a transaction
    const updatedBooking = await this.dataSource.transaction(async (manager) => {
      const b = await manager.findOne(Booking, {
        where: { id: bookingId }, lock: { mode: 'pessimistic_write' },
      });
      if (!b || b.status !== booking.status) throw new ConflictException('Booking has changed');
      const s = await manager.findOne(Slot, { where: { id: booking.slotId } });

      b.status = BookingStatus.CANCELLED;
      s.status = SlotStatus.FREE;

      await manager.save(b);
      await manager.save(s);

      if (session) {
        await manager.update(Session, session.id, { status: SessionStatus.CANCELLED });
      }

      this.logger.log(`Booking ${bookingId} and session ${session?.id ?? 'n/a'} cancelled`);

      return manager.findOne(Booking, {
        where: { id: bookingId },
        relations: ['slot', 'slot.tutor', 'student'],
      });
    });

    // Phase 3: refund outside the transaction (no YooKassa HTTP call inside a DB tx)
    if (session && isRefundable) {
      try {
        await this.paymentsService.refundSessionPayment(session.id);
        this.logger.log(`Refund initiated for session ${session.id}`);
      } catch (refundError) {
        // Non-fatal: booking is already cancelled; log and move on
        this.logger.error(`Refund failed for session ${session.id}`, refundError);
      }
    } else if (session && !isRefundable) {
      this.logger.log(
        `Session ${session.id} cancelled < ${REFUND_WINDOW_HOURS}h before start — no refund`
      );
    }

    if (booking.status === BookingStatus.CONFIRMED) {
      await this.sessionService.notifyBookingCancelled(updatedBooking);
    }
    return this.bookingMapper.mapToResponseDto(updatedBooking);
  }

  async getStudentProfile(userId: string): Promise<Partial<User>> {
    const user = await this.userRepository.findOne({ where: { id: userId } });
    if (!user) throw new NotFoundException('User not found');

    return {
      id: user.id,
      fullName: user.fullName,
      email: user.email,
      phone: user.phone,
      telegram: user.telegram,
      avatarUrl: user.avatarUrl,
      bio: user.bio,
      roles: user.roles,
      createdAt: user.createdAt,
    };
  }

  async updateStudentProfile(
    userId: string,
    dto: UpdateStudentProfileDto
  ): Promise<Partial<User>> {
    const user = await this.userRepository.findOne({ where: { id: userId } });
    if (!user) throw new NotFoundException('User not found');

    if (dto.email && dto.email !== user.email) {
      const existing = await this.userRepository.findOne({ where: { email: dto.email } });
      if (existing) throw new ConflictException('Email already in use');
    }

    if (dto.phone && dto.phone !== user.phone) {
      const existing = await this.userRepository.findOne({ where: { phone: dto.phone } });
      if (existing) throw new ConflictException('Phone already in use');
    }

    if (dto.fullName !== undefined) user.fullName = dto.fullName;
    if (dto.email !== undefined) user.email = dto.email;
    if (dto.phone !== undefined) user.phone = dto.phone;
    if (dto.telegram !== undefined) user.telegram = dto.telegram || null;
    if (dto.avatarUrl !== undefined) user.avatarUrl = dto.avatarUrl;
    if (dto.bio !== undefined) user.bio = dto.bio;

    const saved = await this.userRepository.save(user);

    this.logger.log(`Student profile updated: ${userId}`);

    return {
      id: saved.id,
      fullName: saved.fullName,
      email: saved.email,
      phone: saved.phone,
      telegram: saved.telegram,
      avatarUrl: saved.avatarUrl,
      bio: saved.bio,
      roles: saved.roles,
      createdAt: saved.createdAt,
    };
  }

  async getBookingJoinUrl(studentId: string, bookingId: string): Promise<{ join_url: string }> {
    const booking = await this.bookingRepository.findOne({
      where: { id: bookingId },
      relations: ['slot'],
    });

    if (!booking) throw new NotFoundException('Бронирование не найдено');
    if (booking.studentId !== studentId) throw new ForbiddenException('Нет доступа к этому бронированию');
    if (booking.status === BookingStatus.CANCELLED) throw new BadRequestException('Бронирование отменено');
    if (booking.status === BookingStatus.PENDING) throw new BadRequestException('Оплата ещё не подтверждена');

    const base = this.configService.get<string>('JITSI_BASE_URL', 'https://meet.jit.si');
    const roomName = `platforma-${bookingId.replace(/-/g, '')}`;
    return { join_url: `${base}/${roomName}` };
  }

  async getTutorAvailableSlots(
    tutorId: string
  ): Promise<{ id: string; date: string; time: string; status: SlotStatus; price: number }[]> {
    const tutor = await this.userRepository.findOne({ where: { id: tutorId } });
    if (!tutor) throw new NotFoundException('Тьютор не найден');

    const today = new Date().toISOString().split('T')[0];

    const slots = await this.dataSource.getRepository(Slot).find({
      where: {
        tutor: { id: tutorId },
        date: MoreThanOrEqual(today),
        status: SlotStatus.FREE,
      },
      order: { date: 'ASC', time: 'ASC' },
    });

    return slots.filter(slot => slotStart(slot.date, slot.time) > new Date()).map((slot) => ({
      id: slot.id,
      date: slot.date,
      time: slot.time.substring(0, 5),
      status: slot.status,
      price: Number(slot.price),
    }));
  }
}
