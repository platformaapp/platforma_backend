import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, IsNull, LessThan, LessThanOrEqual, Repository } from 'typeorm';
import { TutorApplication } from '../admin/entities/tutor-application.entity';
import { EmailService } from '../notifications/email.service';

const MAX_ATTEMPTS = 5;

@Injectable()
export class TutorApplicationMailService {
  private readonly logger = new Logger(TutorApplicationMailService.name);

  constructor(
    @InjectRepository(TutorApplication)
    private readonly applications: Repository<TutorApplication>,
    private readonly email: EmailService
  ) {}

  async enqueue(manager: EntityManager, userId: string): Promise<void> {
    const latest = await manager.findOne(TutorApplication, {
      where: { userId }, order: { createdAt: 'DESC' },
    });
    if (latest?.status !== 'pending') return;
    await manager.update(TutorApplication, {
      id: latest.id, status: 'pending', notificationDueAt: IsNull(),
      notificationAcceptedAt: IsNull(), notificationAttempts: 0,
    }, { notificationDueAt: new Date() });
  }

  @Cron('*/30 * * * * *', { waitForCompletion: true })
  async deliverDue(): Promise<void> {
    const due = await this.applications.find({
      where: {
        status: 'pending', notificationAcceptedAt: IsNull(),
        notificationDueAt: LessThanOrEqual(new Date()), notificationAttempts: LessThan(MAX_ATTEMPTS),
      },
      relations: ['user'], order: { notificationDueAt: 'ASC' }, take: 10,
    });
    for (const application of due) {
      const { id, user, notificationAttempts } = application;
      const attempt = notificationAttempts + 1;
      // Claim before sending so concurrent workers cannot send the same attempt.
      // A crashed worker leaves a scheduled retry, not a permanent lock.
      const claim = await this.applications.update({
        id, status: 'pending', notificationAttempts, notificationAcceptedAt: IsNull(),
        notificationDueAt: LessThanOrEqual(new Date()),
      }, {
        notificationAttempts: attempt,
        notificationDueAt: new Date(Date.now() + 60_000 * 3 ** notificationAttempts),
      });
      if (!claim.affected) continue;
      try {
        await this.email.sendTutorApplicationNotification(user);
      } catch (error) {
        const reason = error instanceof ServiceUnavailableException ? error.message : 'Unisender request failed';
        this.logger.error(`Application ${id}: ${reason} (attempt ${attempt}/${MAX_ATTEMPTS})`);
        continue;
      }
      await this.applications.update(id, { notificationAcceptedAt: new Date(), notificationDueAt: null });
      this.logger.log(`Application ${id}: notification accepted by Unisender`);
    }
  }
}
