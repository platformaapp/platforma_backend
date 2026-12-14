import { Booking, BookingStatus } from '../student/entities/booking.entity';
import { Slot, SlotStatus } from '../slots/entities/slot.entity';
import { EmailService } from '../notifications/email.service';
import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Session, SessionStatus } from './entities/session.entity';
import { User } from '../users/user.entity';

@Injectable()
export class SessionService {
  private readonly logger = new Logger(SessionService.name);

  constructor(
    private readonly emailService: EmailService,
    @InjectRepository(Session)
    private sessionsRepository: Repository<Session>,
    @InjectRepository(User)
    private usersRepository: Repository<User>
  ) {}

  async createSession(
    tutorId: string,
    studentId: string,
    startTime: Date,
    endTime: Date,
    price: number
  ): Promise<Session> {
    const tutor = await this.usersRepository.findOne({ where: { id: tutorId } });
    const student = await this.usersRepository.findOne({ where: { id: studentId } });

    if (!tutor || !student) {
      throw new NotFoundException('Tutor or student not found');
    }

    const session = this.sessionsRepository.create({
      tutor,
      student,
      startTime,
      endTime,
      price,
    });

    return await this.sessionsRepository.save(session);
  }

  async findById(sessionId: string): Promise<Session> {
    const session = await this.sessionsRepository.findOne({
      where: { id: sessionId },
      relations: ['tutor', 'student'],
    });

    if (!session) {
      throw new NotFoundException('Session not found');
    }

    return session;
  }

  async confirmPaidSession(sessionId: string, paymentId: string): Promise<void> {
    // The immediate response, webhook and browser callback can race.
    const confirmed = await this.sessionsRepository.manager.transaction(async manager => {
      const result = await manager.update(Session,
        { id: sessionId, status: SessionStatus.PLANNED },
        { status: SessionStatus.CONFIRMED, paymentId }
      );
      if (!result.affected) return false;
      await manager.update(Booking, { sessionId, status: BookingStatus.PENDING }, {
        status: BookingStatus.CONFIRMED,
      });
      return true;
    });
    if (confirmed) await this.notifyBookingConfirmed(sessionId);
  }

  async releaseUnpaidSession(sessionId: string): Promise<void> {
    await this.sessionsRepository.manager.transaction(async manager => {
      const result = await manager.update(Session,
        { id: sessionId, status: SessionStatus.PLANNED },
        { status: SessionStatus.CANCELLED }
      );
      if (!result.affected) return;
      const booking = await manager.findOneBy(Booking, { sessionId, status: BookingStatus.PENDING });
      if (!booking) return;
      const cancelled = await manager.update(Booking,
        { id: booking.id, status: BookingStatus.PENDING }, { status: BookingStatus.CANCELLED }
      );
      if (cancelled.affected) {
        await manager.update(Slot, { id: booking.slotId, status: SlotStatus.BOOKED }, { status: SlotStatus.FREE });
      }
    });
  }

  async notifyBookingCancelled({ slot, student }: Booking): Promise<void> {
    const when = slot.date.split('-').reverse().join('.') + ' в ' + slot.time.slice(0, 5);
    const subject = 'Личная консультация отменена';
    await Promise.all([
      this.emailService.sendAccountNotice(slot.tutor.email, subject,
        `${student.fullName || 'Ученик'} отменил(а) запись на ${when}. Слот снова доступен.`),
      this.emailService.sendAccountNotice(student.email, subject,
        `Вы отменили консультацию на ${when}. Наставник — ${slot.tutor.fullName || 'наставник Platforma'}.`),
    ]);
  }

  async notifyBookingConfirmed(sessionId: string): Promise<void> {
    try {
      const session = await this.findById(sessionId);
      if (session.status !== SessionStatus.CONFIRMED) return;

      const failed = await this.emailService.sendSessionBookingEmails({
        tutor: { email: session.tutor.email, fullName: session.tutor.fullName },
        student: { email: session.student.email, fullName: session.student.fullName },
        startTime: session.startTime,
        price: Number(session.price),
      });
      if (failed.length) {
        this.logger.error(`Session ${sessionId}: booking mail failed for ${failed.join(', ')}`);
      } else {
        this.logger.log(`Session ${sessionId}: booking notifications accepted by Unisender`);
      }
    } catch (error) {
      // A mail failure must not turn a completed booking or payment into a failure.
      this.logger.error(`Session ${sessionId}: booking notification failed (${(error as Error).name})`);
    }
  }
}
