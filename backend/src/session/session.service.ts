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
    const result = await this.sessionsRepository.update(
      { id: sessionId, status: SessionStatus.PLANNED },
      { status: SessionStatus.CONFIRMED, paymentId }
    );
    if (result.affected === 1) await this.notifyTutorOfBooking(sessionId);
  }

  async notifyTutorOfBooking(sessionId: string): Promise<void> {
    try {
      const session = await this.findById(sessionId);
      if (session.status !== SessionStatus.CONFIRMED) return;

      await this.emailService.sendSessionBookingEmail(
        session.tutor.email,
        session.student.fullName,
        session.startTime
      );
    } catch (error) {
      // A mail failure must not turn a completed booking or payment into a failure.
      this.logger.error(`Session ${sessionId}: tutor notification failed (${(error as Error).name})`);
    }
  }
}
