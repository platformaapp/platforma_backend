import { commissionAmounts, effectiveCommissionRate } from '../payments/commission';
import { IsNull, Raw } from 'typeorm';
import { EVENT_UUID_SUFFIX } from '../utils/event-slug';
import { eventPublication, isPublicEvent, PUBLIC_EVENT_REVIEW } from './event-publication';
import { eventSeo, uniqueEventSlug } from './event-seo';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { ConfigService } from '@nestjs/config';
import { User } from '../users/user.entity';
import { VideoProvider, VideoRoom } from './entities/video-room.entity';
import { In, Repository } from 'typeorm';
import { Event, EventStatus, EventType } from './entities/event.entity';
import { CreateEventDto } from './dto/create-event.dto';
import { UpdateEventDto } from './dto/update-event.dto';
import { ParticipationStatus, PaymentStatus, UserEvent } from './entities/user-event.entity';
import { PaymentStatus as PaymentEntityStatus } from '../payments/entities/payment.entity';

import {
  EventDetailResponseDto,
  MentorInfoDto,
  VideoRoomInfoDto,
} from './dto/event-detail-response.dto';
import { CountdownResponseDto } from './dto/countdown-response.dto';
import { EmailService } from '../notifications/email.service';
import { MyOwnConferenceService } from './myownconference.service';
import { CreateVideoRoomDto, VideoRoomResponseDto } from './dto/create-video-room.dto';
import { Payment } from 'src/payments/entities/payment.entity';
import { EventsFeedQueryDto } from './dto/events-feed-query.dto';
import {
  EventFeedItemDto,
  EventsFeedResponseDto,
  MentorDto,
  PaginationDto,
  TimeToEventDto,
} from './dto/events-feed-response.dto';
import { Session } from 'src/session/entities/session.entity';
import {
  MyEventItemDto,
  MyEventsPaginationDto,
  MyEventsResponseDto,
  TimeLeftDto,
  UserInfoDto,
} from './dto/my-events-response.dto';
import { MyEventsFilter, MyEventsQueryDto, MyEventsTimeFilter } from './dto/my-events-query.dto';
import { EventWithParticipantsDto, ParticipantDto } from './dto/event-with-participants.dto';
import { CancelRegistrationResponseDto } from './dto/cancel-registration-response.dto';
import { PaymentsService } from '../payments/payments.service';
import { TutorApplication } from '../admin/entities/tutor-application.entity';

// Overridable via JITSI_BASE_URL env var for self-hosted instances
const DEFAULT_JITSI_BASE_URL = 'https://meet.jit.si';

@Injectable()
export class EventsService {
  private readonly logger = new Logger(EventsService.name);

  constructor(
    @InjectRepository(Event)
    private readonly eventsRepository: Repository<Event>,
    @InjectRepository(User)
    private readonly usersRepository: Repository<User>,
    @InjectRepository(VideoRoom)
    private readonly videoRoomRepository: Repository<VideoRoom>,
    @InjectRepository(UserEvent)
    private readonly userEventRepository: Repository<UserEvent>,
    private readonly emailService: EmailService,
    private readonly myOwnConferenceService: MyOwnConferenceService,
    private readonly configService: ConfigService,
    @InjectRepository(Payment)
    private readonly paymentRepository: Repository<Payment>,
    @InjectRepository(Session)
    private readonly sessionRepository: Repository<Session>,
    @InjectRepository(TutorApplication)
    private readonly tutorApplicationRepository: Repository<TutorApplication>,
    private readonly paymentsService: PaymentsService
  ) {}

  async createEvent(createEventDto: CreateEventDto, mentorId: string): Promise<Event> {
    if (createEventDto.sessionId) {
      const existingEvent = await this.eventsRepository.findOne({
        where: { sessionId: createEventDto.sessionId },
      });

      if (existingEvent) {
        throw new ConflictException('Для этой сессии уже создано событие');
      }
    }

    let startDate = createEventDto.datetime_start ? new Date(createEventDto.datetime_start) : null;
    let endDate = createEventDto.datetime_end ? new Date(createEventDto.datetime_end) : null;
    const now = new Date();

    const mentor = await this.usersRepository.findOne({
      where: { id: mentorId },
    });

    if (!mentor || !mentor.roles.includes('tutor')) {
      throw new ForbiddenException('Только наставники могут создавать события');
    }

    // SESSION_BASED events are tied to a confirmed, paid session — allow any tutor
    // (even pending approval) to create them so sessions can actually take place.
    // STANDALONE (group) events require an approved application.
    const isSessionEvent = !!createEventDto.sessionId;
    if (!isSessionEvent) {
      const application = await this.tutorApplicationRepository.findOne({
        where: { userId: mentorId },
        order: { createdAt: 'DESC' },
      });
      if (!application || application.status !== 'approved') {
        throw new ForbiddenException('Создавать события могут только наставники с подтверждённым статусом');
      }
    }

    let session: Session | null = null;
    if (createEventDto.sessionId) {
      session = await this.sessionRepository.findOne({
        where: {
          id: createEventDto.sessionId,
          tutorId: mentorId,
        },
        relations: ['student', 'payment'],
      });

      if (!session) {
        throw new NotFoundException('Сессия не найдена или у вас нет к ней доступа');
      }

      if (session.price > 0 && !session.paymentId) {
        throw new BadRequestException('Сессия не оплачена, нельзя создать событие');
      }

      if (!startDate) {
        startDate = session.startTime;
      }
      if (!endDate) {
        endDate = session.endTime;
      }
      if (createEventDto.price === undefined || createEventDto.price === null) {
        createEventDto.price = Number(session.price);
      }
    }

    if (!startDate || !endDate) {
      throw new BadRequestException('Не указано время начала и окончания события');
    }

    if (startDate >= endDate) {
      throw new BadRequestException('Время окончания должно быть позже времени начала');
    }

    if (startDate <= now) {
      throw new BadRequestException('Время начала должно быть в будущем');
    }

    const durationMinutes = Math.round((endDate.getTime() - startDate.getTime()) / (1000 * 60));

    const rate = await effectiveCommissionRate(this.eventsRepository.manager, mentor.commissionRate);
    const { platformFee, mentorRevenue } = commissionAmounts(createEventDto.price, rate);

    const event = this.eventsRepository.create({
      slug: await uniqueEventSlug(this.eventsRepository, createEventDto.title),
      title: createEventDto.title,
      description: createEventDto.description || '',
      datetimeStart: startDate,
      datetimeEnd: endDate,
      durationMinutes,
      price: createEventDto.price,
      platformFee,
      mentorRevenue,
      maxParticipants: createEventDto.max_participants || 30,
      mentorId,
      status: EventStatus.SCHEDULED,
      reviewState: session ? null : 'pending',
      session: session ? { id: session.id } : undefined,
      sessionId: session?.id,
      type: session ? EventType.SESSION_BASED : EventType.STANDALONE,
      coverUrl: createEventDto.coverUrl || null,
      category: createEventDto.category ?? null,
      topic: createEventDto.topic ?? null,
      tags: createEventDto.tags ?? [],
    });

    const savedEvent = await this.eventsRepository.save(event);

    // Run webinar creation and notifications in background — do not block the response
    const savedEventId = savedEvent.id;
    setImmediate(() => {
      (async () => {
        try {
          const { url, roomName } = this.buildJitsiRoom(savedEventId);
          const videoRoom = this.videoRoomRepository.create({
            event: { id: savedEventId },
            provider: VideoProvider.JITSI,
            url,
            externalId: roomName,
            moderatorUrl: url,
          });
          await this.videoRoomRepository.save(videoRoom);
          this.logger.log(`Jitsi room created for event ${savedEventId}: ${url}`);
        } catch (error) {
          this.logger.error(`Failed to create Jitsi room for event ${savedEventId}`, error);
        }

        try {
          await this.sendEventCreatedNotification(savedEvent);
        } catch (error) {
          this.logger.error(`Failed to send event created notification for ${savedEventId}`, error);
        }
      })();
    });

    if (session) {
      await this.autoRegisterStudentForSessionEvent(savedEvent, session);
    }

    return savedEvent;
  }

  async updateEvent(
    eventId: string,
    updateEventDto: UpdateEventDto,
    mentorId: string
  ): Promise<Event> {
    const event = await this.eventsRepository.findOne({
      where: { id: eventId },
      relations: ['userEvents'],
    });

    if (!event) {
      throw new NotFoundException('Событие не найдено');
    }

    const originalDateTimeStart = new Date(event.datetimeStart);
    const originalDateTimeEnd = new Date(event.datetimeEnd);

    if (event.mentorId !== mentorId) {
      throw new ForbiddenException('Вы можете редактировать только свои события');
    }

    if (event.status === EventStatus.CANCELLED) throw new BadRequestException('Событие отменено');

    const now = new Date();
    if (updateEventDto.datetime_start !== undefined || updateEventDto.datetime_end !== undefined) {
      const start = new Date(updateEventDto.datetime_start ?? event.datetimeStart);
      const end = new Date(updateEventDto.datetime_end ?? event.datetimeEnd);
      if (start <= now || start >= end) {
        throw new BadRequestException('Укажите будущее время начала и более позднее время окончания');
      }
    }
    if (event.datetimeStart <= now && event.status !== EventStatus.DRAFT && event.reviewState !== 'rejected') {
      if (updateEventDto.title !== undefined) {
        throw new BadRequestException('Нельзя изменять название после начала события');
      }
      if (updateEventDto.datetime_start !== undefined) {
        throw new BadRequestException('Нельзя изменять время после начала события');
      }
      if (updateEventDto.price !== undefined) {
        throw new BadRequestException('Нельзя изменять цену после начала события');
      }
    }

    if (updateEventDto.max_participants !== undefined) {
      const currentParticipants = event.userEvents?.length || 0;
      if (updateEventDto.max_participants < currentParticipants) {
        throw new BadRequestException(
          `Новый лимит участников (${updateEventDto.max_participants}) меньше текущего количества записанных (${currentParticipants})`
        );
      }
    }

    const isDateTimeStartChanged =
      updateEventDto.datetime_start !== undefined &&
      new Date(updateEventDto.datetime_start).getTime() !== originalDateTimeStart.getTime();

    const isDateTimeEndChanged =
      updateEventDto.datetime_end !== undefined &&
      new Date(updateEventDto.datetime_end).getTime() !== originalDateTimeEnd.getTime();

    const isDateTimeChanged = isDateTimeStartChanged || isDateTimeEndChanged;

    const isPriceChanged =
      updateEventDto.price !== undefined && updateEventDto.price !== event.price;

    if (updateEventDto.title !== undefined) {
      event.title = updateEventDto.title;
    }

    if (updateEventDto.description !== undefined) {
      event.description = updateEventDto.description;
    }

    if (updateEventDto.datetime_start !== undefined) {
      event.datetimeStart = new Date(updateEventDto.datetime_start);
    }

    if (updateEventDto.datetime_end !== undefined) {
      event.datetimeEnd = new Date(updateEventDto.datetime_end);

      // If the event was already marked ENDED but the new end time is in the future, restore status
      if (event.status === EventStatus.ENDED && event.datetimeEnd > now) {
        event.status = event.datetimeStart <= now ? EventStatus.ACTIVE : EventStatus.SCHEDULED;
      }
    }

    if (updateEventDto.datetime_start || updateEventDto.datetime_end) {
      event.durationMinutes = Math.round(
        (event.datetimeEnd.getTime() - event.datetimeStart.getTime()) / (1000 * 60)
      );
    }

    const paidRegistrations = await this.userEventRepository.count({
      where: { eventId, paymentStatus: PaymentStatus.PAID },
    });

    if (paidRegistrations > 0) {
      const blockedFields: string[] = [];
      if (updateEventDto.title !== undefined) blockedFields.push('title');
      if (updateEventDto.description !== undefined) blockedFields.push('description');
      if (updateEventDto.datetime_start !== undefined) blockedFields.push('datetime_start');
      if (updateEventDto.datetime_end !== undefined) blockedFields.push('datetime_end');
      if (updateEventDto.price !== undefined) blockedFields.push('price');
      if (updateEventDto.max_participants !== undefined) blockedFields.push('max_participants');

      if (blockedFields.length > 0) {
        throw new BadRequestException(
          'Нельзя изменять параметры события, так как уже есть оплаченные регистрации. Разрешено менять обложку, формат и теги.'
        );
      }
    }

    if (isPriceChanged) {
      const mentor = await this.usersRepository.findOneByOrFail({ id: mentorId });
      const rate = await effectiveCommissionRate(this.eventsRepository.manager, mentor.commissionRate);
      event.price = updateEventDto.price;
      Object.assign(event, commissionAmounts(event.price, rate));
    }

    if (updateEventDto.max_participants !== undefined) {
      event.maxParticipants = updateEventDto.max_participants;
    }

    if (updateEventDto.coverUrl !== undefined) {
      event.coverUrl = updateEventDto.coverUrl;
    }

    if (updateEventDto.tags !== undefined) event.tags = updateEventDto.tags;

    if (updateEventDto.category !== undefined) {
      event.category = updateEventDto.category;
    }

    event.updatedAt = new Date();

    const updatedEvent = await this.eventsRepository.save(event);

    // Run external calls in background — do not block the response
    setImmediate(() => {
      (async () => {
        if (isDateTimeChanged && event.userEvents && event.userEvents.length > 0) {
          await this.notifyParticipantsAboutTimeChange(updatedEvent, originalDateTimeStart);
        }

        if (updatedEvent.videoRoom?.externalId &&
            updatedEvent.videoRoom.provider === VideoProvider.MY_OWN_CONFERENCE) {
          try {
            await this.myOwnConferenceService.updateWebinar(updatedEvent.videoRoom.externalId, {
              name: updatedEvent.title,
              start: this.myOwnConferenceService.formatDateForAPI(updatedEvent.datetimeStart),
              duration: updatedEvent.durationMinutes,
            });
          } catch (error) {
            this.logger.error('Failed to update MyOwnConference webinar room', error);
          }
        }
      })();
    });

    return updatedEvent;
  }

  async registerForEvent(
    eventId: string,
    studentId: string,
    paymentMethodId?: string
  ): Promise<{ userEvent: UserEvent; paymentRequired: boolean; confirmationUrl?: string; yookassaPaymentId?: string; paymentError?: string }> {
    const { event, student, savedUserEvent, firstRegistration } = await this.eventsRepository.manager.transaction(async manager => {
      const locked = await manager.findOne(Event, {
        where: { id: eventId }, lock: { mode: 'pessimistic_write' }, loadEagerRelations: false,
      });
      if (!locked) throw new NotFoundException('Событие не найдено');
      const event = await manager.findOneOrFail(Event, { where: { id: eventId }, relations: ['mentor'] });

      if (!event.datetimeStart || event.datetimeStart <= new Date()) {
        throw new BadRequestException('Нельзя записаться на событие после его начала');
      }
      if (!isPublicEvent(event)) throw new BadRequestException('Событие недоступно для записи');
      if (event.mentorId === studentId) throw new BadRequestException('Наставник не может записаться на свое событие');

      const student = await manager.findOneBy(User, { id: studentId, isBlocked: false, deletedAt: IsNull() });
      if (!student) throw new NotFoundException('Пользователь не найден');
      const previous = await manager.findOneBy(UserEvent, { eventId, userId: studentId });
      if (previous && previous.status !== ParticipationStatus.CANCELLED && previous.paymentStatus !== PaymentStatus.FAILED) {
        throw new ConflictException('Вы уже записаны на это событие');
      }

      const currentParticipants = await manager.countBy(UserEvent, {
        eventId, status: In([ParticipationStatus.REGISTERED, ParticipationStatus.ATTENDED, ParticipationStatus.PENDING]),
      });
      const alreadyReserved = previous?.status === ParticipationStatus.PENDING || previous?.status === ParticipationStatus.REGISTERED;
      if (!alreadyReserved && currentParticipants >= event.maxParticipants) {
        throw new BadRequestException('Достигнут лимит участников');
      }

      const free = Number(event.price) <= 0;
      const registration = previous ?? manager.create(UserEvent, { eventId, userId: studentId });
      registration.status = free ? ParticipationStatus.REGISTERED : ParticipationStatus.PENDING;
      registration.paymentStatus = free ? PaymentStatus.PAID : PaymentStatus.PENDING;
      registration.mentorRevenue = free ? 0 : null;
      if (previous) {
        registration.yookassaPaymentId = null;
        registration.yookassaRefundId = null;
        registration.refundedAt = null;
      }
      const savedUserEvent = await manager.save(registration);
      return { event, student, savedUserEvent, firstRegistration: !previous || free };
    });

    if (!firstRegistration) return this.initiateEventPaymentIfNeeded(savedUserEvent, event, studentId, paymentMethodId);

    // Run external calls in background — do not block the response
    setImmediate(() => {
      (async () => {
        if (
          event.videoRoom?.externalId &&
          event.videoRoom.provider === VideoProvider.MY_OWN_CONFERENCE
        ) {
          try {
            await this.myOwnConferenceService.addAttendeeToWebinar(
              event.videoRoom.externalId,
              student.email,
              student.fullName || student.email.split('@')[0]
            );
          } catch (error) {
            this.logger.error('Failed to add attendee to webinar', error);
          }
        }

        try {
          await this.notifyMentorAboutNewRegistration(event, student);
        } catch (error) {
          this.logger.error('Failed to notify mentor about registration', error);
        }

        try {
          await this.notifyStudentAboutRegistration(event, student, event.price <= 0);
        } catch (error) {
          this.logger.error('Failed to send registration confirmation to student', error);
        }
      })();
    });

    return this.initiateEventPaymentIfNeeded(savedUserEvent, event, studentId, paymentMethodId);
  }

  private async initiateEventPaymentIfNeeded(
    userEvent: UserEvent,
    event: Event,
    studentId: string,
    paymentMethodId?: string
  ): Promise<{ userEvent: UserEvent; paymentRequired: boolean; confirmationUrl?: string; yookassaPaymentId?: string; paymentError?: string }> {
    if (event.price <= 0) {
      return { userEvent, paymentRequired: false };
    }

    try {
      const paymentResult = await this.paymentsService.createEventPayment(
        studentId,
        event.id,
        paymentMethodId
      );

      const refreshed = await this.userEventRepository.findOne({ where: { id: userEvent.id } });

      // When a saved card auto-pays without 3DS, status is 'succeeded' and no confirmationUrl
      const autoPaySucceeded = !paymentResult.confirmationUrl && paymentResult.status === 'succeeded';

      return {
        userEvent: refreshed ?? userEvent,
        paymentRequired: !autoPaySucceeded,
        confirmationUrl: paymentResult.confirmationUrl,
        yookassaPaymentId: paymentResult.yookassaPaymentId,
      };
    } catch (error) {
      const msg = (error as Error).message;
      this.logger.error(`Failed to initiate payment for event ${event.id}: ${msg}`);
      // Mark payment as failed so the client knows to retry
      try {
        await this.userEventRepository.update(userEvent.id, {
          paymentStatus: PaymentStatus.FAILED,
        });
      } catch {
        // non-critical
      }
      return { userEvent, paymentRequired: true, paymentError: msg };
    }
  }

  async getRegisteredParticipantsCount(eventId: string): Promise<number> {
    return await this.userEventRepository.count({
      where: {
        eventId,
        status: ParticipationStatus.REGISTERED,
      },
    });
  }

  async changeEventReview(eventId: string, mentorId: string, action: 'submit' | 'withdraw'): Promise<void> {
    const event = await this.eventsRepository.findOneBy({ id: eventId, mentorId, type: EventType.STANDALONE });
    if (!event) throw new NotFoundException('Событие не найдено');
    if (event.isBlocked || event.status === EventStatus.CANCELLED) throw new BadRequestException('Событие недоступно для модерации');
    const publication = eventPublication(event);
    if (action === 'withdraw' ? publication !== 'pending' : publication !== 'draft' && publication !== 'rejected') {
      throw new ConflictException('Состояние заявки изменилось. Обновите страницу.');
    }
    if (action === 'submit' && (!event.datetimeStart || event.datetimeStart <= new Date())) {
      throw new BadRequestException('Перед отправкой выберите будущую дату события');
    }
    const result = await this.eventsRepository.update(
      { id: eventId, mentorId, isBlocked: false, status: event.status, reviewState: event.reviewState ?? IsNull() },
      action === 'withdraw'
        ? { status: EventStatus.DRAFT, reviewState: null }
        : { status: EventStatus.SCHEDULED, reviewState: 'pending', approvedAt: null, adminModerationComment: null }
    );
    if (!result.affected) throw new ConflictException('Состояние заявки изменилось. Обновите страницу.');
    if (action === 'submit') void this.sendEventCreatedNotification(event).catch(error =>
      this.logger.error(`Could not send review notification for event ${eventId}`, error)
    );
  }

  async copyCancelledEvent(eventId: string, mentorId: string): Promise<{ id: string }> {
    const event = await this.eventsRepository.findOneBy({
      id: eventId, mentorId, status: EventStatus.CANCELLED, type: EventType.STANDALONE,
    });
    if (!event) throw new NotFoundException('Отменённое событие не найдено');
    const copy = await this.eventsRepository.save(this.eventsRepository.create({
      mentorId, type: EventType.STANDALONE, status: EventStatus.DRAFT,
      slug: await uniqueEventSlug(this.eventsRepository, event.title),
      title: event.title, description: event.description, durationMinutes: event.durationMinutes,
      price: event.price, platformFee: event.platformFee, mentorRevenue: event.mentorRevenue,
      maxParticipants: event.maxParticipants, coverUrl: event.coverUrl, tags: event.tags,
      category: event.category, topic: event.topic,
    }));
    return { id: copy.id };
  }

  async deleteEvent(eventId: string, mentorId: string): Promise<void> {
    const cancellation = await this.eventsRepository.manager.transaction(async manager => {
      const event = await manager.findOne(Event, {
        where: { id: eventId }, lock: { mode: 'pessimistic_write' }, loadEagerRelations: false,
      });
      if (!event) throw new NotFoundException('Событие не найдено');
      if (event.mentorId !== mentorId) throw new ForbiddenException('Вы можете отменять только свои события');
      if (event.status === EventStatus.CANCELLED) return null;
      if (event.datetimeStart && event.datetimeStart <= new Date()) {
        throw new BadRequestException('Нельзя отменить событие после его начала');
      }

      const registrations = await manager.find(UserEvent, { where: { eventId }, relations: ['user'] });
      if (Number(event.price) > 0 && registrations.some(ue => [PaymentStatus.PAID, PaymentStatus.PENDING].includes(ue.paymentStatus))) {
        throw new ConflictException('Есть оплаченные или незавершённые платежи. Обратитесь в поддержку для отмены и возврата.');
      }

      await manager.update(Event, eventId, { status: EventStatus.CANCELLED });
      const participants = registrations.filter(ue => ue.status === ParticipationStatus.REGISTERED);
      return { event, participants };
    });
    if (!cancellation) return;
    const { event, participants } = cancellation;
    if (participants.length > 0) {
      this.notifyParticipantsAboutCancellation(event, participants).catch((error) =>
        console.error('Error in cancellation notifications:', error)
      );
    }
  }

  async getEventDetails(eventId: string, userId?: string): Promise<EventDetailResponseDto> {
    const event = await this.eventsRepository.findOne({
      where: { id: eventId },
      relations: ['mentor', 'videoRoom', 'userEvents', 'userEvents.user'],
    });

    if (!event || (!isPublicEvent(event) && event.mentorId !== userId &&
        !event.userEvents?.some(entry => entry.user?.id === userId && !!userId))) {
      throw new NotFoundException('Событие не найдено');
    }

    const registeredCount = await this.getRegisteredParticipantsCount(eventId);

    const countdown = this.calculateCountdown(event.datetimeStart);

    const durationMinutes = this.calculateDurationMinutes(event.datetimeStart, event.datetimeEnd);

    const mentorInfo: MentorInfoDto = {
      id: event.mentor.id,
      name: event.mentor.fullName || event.mentor.email.split('@')[0],
    };

    const videoRoomInfo: VideoRoomInfoDto = {
      url: this.checkIfUserCanJoin(event, userId) ? event.videoRoom?.url ?? null : null,
    };

    return {
      id: event.id,
      title: event.title,
      mentor: mentorInfo,
      countdown,
      max_participants: event.maxParticipants,
      registered_count: registeredCount,
      video_room: videoRoomInfo,
      status: event.status,
      description: event.description,
      price: event.price,
      platform_fee: event.platformFee,
      mentor_revenue: event.mentorRevenue,
      duration_minutes: durationMinutes,
      datetime_start: event.datetimeStart?.toISOString() || null,
      datetime_end: event.datetimeEnd?.toISOString() || null,
      topic: event.topic,
      tags: event.tags ?? [],
    };
  }

  async getEventCountdown(eventId: string): Promise<CountdownResponseDto> {
    const event = await this.eventsRepository.findOne({
      where: { id: eventId },
    });

    if (!event) {
      throw new NotFoundException('Событие не найдено');
    }

    const now = new Date();
    let status: 'upcoming' | 'active' | 'ended' | 'cancelled' = 'upcoming';

    if (event.status === EventStatus.CANCELLED) {
      status = 'cancelled';
    } else if (event.status === EventStatus.ENDED) {
      status = 'ended';
    } else if (event.datetimeStart <= now && event.datetimeEnd > now) {
      status = 'active';
    } else if (event.datetimeEnd <= now) {
      status = 'ended';
    }

    const countdownInfo = this.calculateDetailedCountdown(event.datetimeStart, status);

    return {
      countdown: countdownInfo.countdown,
      seconds_remaining: countdownInfo.secondsRemaining,
      status,
    };
  }

  private async sendEventCreatedNotification(event: Event): Promise<void> {
    try {
      const mentor = await this.usersRepository.findOne({
        where: { id: event.mentorId },
      });

      if (mentor && mentor.email) {
        await this.emailService.sendEventCreatedEmail(
          mentor.email,
          mentor.fullName || mentor.email.split('@')[0],
          event.title,
          event.datetimeStart.toISOString(),
          event.price,
          event.maxParticipants
        );
      }
    } catch (error) {
      console.error('Failed to send event created notification:', error);
    }
  }

  private calculateDurationMinutes(start?: Date | null, end?: Date | null): number | null {
    if (!start || !end) {
      return null;
    }

    const durationMs = end.getTime() - start.getTime();
    return Math.floor(durationMs / 60000);
  }

  private calculateCountdown(eventStart: Date): string {
    const now = new Date();
    const timeDiff = eventStart.getTime() - now.getTime();

    if (timeDiff <= 0) {
      return 'Событие началось';
    }

    const days = Math.floor(timeDiff / (1000 * 60 * 60 * 24));
    const hours = Math.floor((timeDiff % (1000 * 60 * 60 * 24)) / (1000 * 60 * 60));
    const minutes = Math.floor((timeDiff % (1000 * 60 * 60)) / (1000 * 60));

    const parts: string[] = [];

    if (days > 0) {
      parts.push(`${days} ${this.getRussianWord(days, ['день', 'дня', 'дней'])}`);
    }

    if (hours > 0) {
      parts.push(`${hours} ${this.getRussianWord(hours, ['час', 'часа', 'часов'])}`);
    }

    if (minutes > 0 || parts.length === 0) {
      parts.push(`${minutes} ${this.getRussianWord(minutes, ['минута', 'минуты', 'минут'])}`);
    }

    return parts.join(' ');
  }

  private formatCountdown(days: number, hours: number, minutes: number, seconds: number): string {
    const parts: string[] = [];

    if (days > 0) {
      parts.push(`${days} ${this.getRussianWord(days, ['день', 'дня', 'дней'])}`);
    }

    if (hours > 0) {
      parts.push(`${hours} ${this.getRussianWord(hours, ['час', 'часа', 'часов'])}`);
    }

    if (minutes > 0) {
      parts.push(`${minutes} ${this.getRussianWord(minutes, ['минута', 'минуты', 'минут'])}`);
    }

    if (days === 0 && hours === 0 && minutes < 60) {
      parts.push(`${seconds} ${this.getRussianWord(seconds, ['секунда', 'секунды', 'секунд'])}`);
    }

    if (days === 0 && hours === 0 && minutes === 0) {
      return `Меньше минуты`;
    }

    return parts.join(' ') || 'Событие скоро начнется';
  }

  private calculateDetailedCountdown(
    eventStart: Date,
    status: string
  ): { countdown: string; secondsRemaining?: number } {
    const now = new Date();

    if (status === 'cancelled') {
      return { countdown: 'Событие отменено' };
    }

    if (status === 'ended') {
      return { countdown: 'Событие завершено' };
    }

    if (status === 'active') {
      return { countdown: 'Событие идет сейчас' };
    }

    const timeDiff = eventStart.getTime() - now.getTime();

    if (timeDiff <= 0) {
      return { countdown: 'Событие началось' };
    }

    const secondsRemaining = Math.floor(timeDiff / 1000);
    const days = Math.floor(secondsRemaining / (3600 * 24));
    const hours = Math.floor((secondsRemaining % (3600 * 24)) / 3600);
    const minutes = Math.floor((secondsRemaining % 3600) / 60);
    const seconds = secondsRemaining % 60;

    const countdown = this.formatCountdown(days, hours, minutes, seconds);

    return {
      countdown,
      secondsRemaining,
    };
  }

  private getRussianWord(count: number, words: [string, string, string]): string {
    const cases = [2, 0, 1, 1, 1, 2];
    return words[count % 100 > 4 && count % 100 < 20 ? 2 : cases[Math.min(count % 10, 5)]];
  }

  private async deleteVideoRoom(videoRoomId: string): Promise<void> {
    try {
      const videoRoom = await this.videoRoomRepository.findOne({
        where: { id: videoRoomId },
      });

      if (videoRoom && videoRoom.externalId) {
        if (videoRoom.provider === VideoProvider.MY_OWN_CONFERENCE) {
          await this.myOwnConferenceService.deleteWebinar(videoRoom.externalId);
        }
        await this.videoRoomRepository.remove(videoRoom);
      }
    } catch (error) {
      console.error('Ошибка при удалении видеокомнаты:', error);
    }
  }

  private async notifyParticipantsAboutTimeChange(event: Event, oldDateTime: Date): Promise<void> {
    try {
      const userEvents = await this.userEventRepository.find({
        where: {
          eventId: event.id,
          status: ParticipationStatus.REGISTERED,
        },
        relations: ['user'],
      });

      if (!userEvents || userEvents.length === 0) {
        console.log('No participants to notify about time change');
        return;
      }

      const mentor = await this.usersRepository.findOne({
        where: { id: event.mentorId },
      });

      const mentorName = mentor?.fullName || mentor?.email.split('@')[0] || 'Наставник';

      const emailPromises = userEvents.map(async (userEvent) => {
        const student = userEvent.user;
        if (student && student.email) {
          await this.emailService.sendEventTimeChangedEmail(
            student.email,
            student.fullName || student.email.split('@')[0],
            event.title,
            oldDateTime.toISOString(),
            event.datetimeStart.toISOString(),
            mentorName
          );
        }
      });

      await Promise.allSettled(emailPromises);

      console.log(`Time change notifications sent to ${userEvents.length} participants`);
    } catch (error) {
      console.error('Failed to send time change notifications:', error);
    }
  }

  private async notifyStudentAboutRegistration(event: Event, student: User, isPaid: boolean): Promise<void> {
    try {
      const mentor = await this.usersRepository.findOne({ where: { id: event.mentorId } });
      const mentorName = mentor?.fullName || mentor?.email?.split('@')[0] || 'Наставник';

      await this.emailService.sendEventRegistrationConfirmationEmail({
        email: student.email,
        studentName: student.fullName || student.email.split('@')[0],
        eventTitle: event.title,
        mentorName,
        eventDateTime: event.datetimeStart.toISOString(),
        eventPrice: event.price,
        eventId: event.id,
        isPaid,
      });
    } catch (error) {
      this.logger.error('Failed to send registration confirmation to student', error);
    }
  }

  private async notifyMentorAboutNewRegistration(event: Event, student: User): Promise<void> {
    try {
      const mentor = await this.usersRepository.findOne({
        where: { id: event.mentorId },
      });

      if (!mentor || !mentor.email) {
        console.log('Mentor not found or has no email');
        return;
      }

      const registeredCount = await this.getRegisteredParticipantsCount(event.id);

      await this.emailService.sendNewRegistrationEmail(
        mentor.email,
        mentor.fullName || mentor.email.split('@')[0],
        event.title,
        student.fullName || student.email.split('@')[0],
        student.email,
        event.datetimeStart.toISOString(),
        registeredCount,
        event.maxParticipants,
        event.price
      );

      console.log(`New registration notification sent to mentor for event: ${event.title}`);
    } catch (error) {
      console.error('Failed to send new registration notification:', error);
    }
  }

  private async notifyParticipantsAboutCancellation(
    event: Event,
    participants: UserEvent[]
  ): Promise<void> {
    try {
      const mentor = await this.usersRepository.findOne({
        where: { id: event.mentorId },
      });

      const mentorName = mentor?.fullName || mentor?.email.split('@')[0] || 'Наставник';

      const emailPromises = participants.map(async (userEvent) => {
        const student = userEvent.user;
        if (student && student.email) {
          let refundInfo = '';
          if (event.price > 0) {
            if (userEvent.paymentStatus === PaymentStatus.PAID) {
              refundInfo = 'Средства за оплаченное участие будут возвращены автоматически.';
            } else if (userEvent.paymentStatus === PaymentStatus.PENDING) {
              refundInfo = 'Ожидающая оплата была отменена, плата с вас не будет взиматься.';
            }
          }

          await this.emailService.sendEventCancelledEmail(
            student.email,
            student.fullName || student.email.split('@')[0],
            event.title,
            mentorName,
            event.datetimeStart.toISOString(),
            event.price,
            refundInfo
          );
        }
      });

      await Promise.allSettled(emailPromises);

      console.log(`Cancellation notifications sent to ${participants.length} participants`);
    } catch (error) {
      console.error('Failed to send cancellation notifications:', error);
    }
  }

  async getEventJoinUrl(eventId: string, userId: string): Promise<{ join_url: string }> {
    const event = await this.eventsRepository.findOne({
      where: { id: eventId },
      relations: [
        'videoRoom',
        'userEvents',
        'mentor',
        'userEvents.user',
        'session',
        'session.payment',
      ],
    });

    if (!event) {
      throw new NotFoundException('Событие не найдено');
    }

    const userRegistration = await this.userEventRepository.findOne({
      where: {
        eventId,
        userId,
        status: In([ParticipationStatus.REGISTERED, ParticipationStatus.PENDING]),
      },
    });

    const isMentor = event.mentorId === userId;

    this.logger.log(`=== DEBUG ACCESS CHECK ===`);
    this.logger.log(
      `User: ${userId}, Event: ${eventId}, Price: ${event.price}, isMentor: ${isMentor}`
    );

    if (userRegistration) {
      this.logger.log(
        `User registration found: ${userRegistration.id}, PaymentStatus: ${userRegistration.paymentStatus}`
      );
    } else {
      this.logger.log(`No user registration found`);
    }

    if (event.price > 0 && !isMentor) {
      if (event.type === EventType.SESSION_BASED && event.session) {
        if (!event.session.paymentId) {
          throw new ForbiddenException('Сессия не оплачена');
        }

        const payment = await this.paymentRepository.findOne({
          where: { id: event.session.paymentId },
        });

        if (!payment || payment.status !== PaymentEntityStatus.SUCCESS) {
          throw new ForbiddenException('Сессия не оплачена');
        }
      } else {
        if (!userRegistration) {
          throw new ForbiddenException('Вы не записаны на это событие');
        }

        if (userRegistration.paymentStatus === PaymentStatus.FAILED) {
          throw new ForbiddenException('Оплата не прошла. Повторите попытку оплаты через регистрацию на событие');
        }
        if (userRegistration.paymentStatus === PaymentStatus.PENDING) {
          // Sync with YooKassa in case the user paid but the callback was never called
          if (userRegistration.yookassaPaymentId) {
            try {
              await this.paymentsService.handlePaymentCallback(userRegistration.yookassaPaymentId);
              const refreshed = await this.userEventRepository.findOne({ where: { id: userRegistration.id } });
              if (!refreshed || refreshed.paymentStatus !== PaymentStatus.PAID) {
                throw new ForbiddenException('Оплата не подтверждена. Завершите оплату и повторите попытку');
              }
            } catch (err) {
              if (err instanceof ForbiddenException) throw err;
              throw new ForbiddenException('Оплата не подтверждена. Завершите оплату и повторите попытку');
            }
          } else {
            throw new ForbiddenException('Необходимо оплатить событие для доступа к видеочату');
          }
        }
      }
    }

    if (!userRegistration && !isMentor) {
      throw new ForbiddenException('Вы не записаны на это событие');
    }

    if (event.status === EventStatus.CANCELLED) {
      throw new BadRequestException('Событие было отменено');
    }

    if (!event.videoRoom) {
      this.logger.warn(`Video room missing for event ${eventId}, creating on-demand`);
      try {
        const { url, roomName } = this.buildJitsiRoom(eventId);
        const videoRoom = this.videoRoomRepository.create({
          event: { id: eventId } as Event,
          provider: VideoProvider.JITSI,
          url,
          externalId: roomName,
          moderatorUrl: url,
        });
        event.videoRoom = await this.videoRoomRepository.save(videoRoom);
        this.logger.log(`Jitsi room created on-demand for event ${eventId}: ${url}`);
      } catch (createErr) {
        this.logger.error(`On-demand Jitsi room creation failed for event ${eventId}`, createErr);
        throw new NotFoundException('Видеокомната не найдена. Попробуйте позже.');
      }
    }

    // For Jitsi: rebuild URL from externalId + configured base so existing
    // DB records with old meet.jit.si URLs automatically use the self-hosted server.
    if (event.videoRoom.provider === VideoProvider.JITSI) {
      const base = this.configService.get<string>('JITSI_BASE_URL', DEFAULT_JITSI_BASE_URL);
      const url = `${base}/${event.videoRoom.externalId}`;
      return { join_url: url };
    }

    // For any other non-MyOwnConference provider return stored URL directly.
    if (event.videoRoom.provider !== VideoProvider.MY_OWN_CONFERENCE) {
      const url = isMentor
        ? (event.videoRoom.moderatorUrl || event.videoRoom.url)
        : event.videoRoom.url;
      return { join_url: url };
    }

    // MyOwnConference: generate a personal attendee link
    try {
      if (isMentor && event.videoRoom.moderatorUrl) {
        return { join_url: event.videoRoom.moderatorUrl };
      }

      const user = await this.usersRepository.findOne({ where: { id: userId } });
      if (!user) throw new NotFoundException('Пользователь не найден');

      const attendeeLink = await this.myOwnConferenceService.getAttendeeLink(
        event.videoRoom.externalId,
        user.email
      );

      return { join_url: attendeeLink || event.videoRoom.url };
    } catch (error) {
      this.logger.error('Failed to get MyOwnConference attendee link, using general URL', error);
      return { join_url: event.videoRoom.url };
    }
  }

  async createVideoRoom(
    createVideoRoomDto: CreateVideoRoomDto,
    userId: string
  ): Promise<VideoRoomResponseDto> {
    const { event_id, provider } = createVideoRoomDto;

    const event = await this.eventsRepository.findOne({
      where: { id: event_id },
      relations: ['mentor'],
    });

    if (!event) {
      throw new NotFoundException('Событие не найдено');
    }

    if (event.mentorId !== userId) {
      throw new ForbiddenException('Вы можете создавать видеокомнаты только для своих событий');
    }

    const existingVideoRoom = await this.videoRoomRepository.findOne({
      where: { eventId: event_id },
    });

    if (existingVideoRoom) {
      throw new ConflictException('Видеокомната для этого события уже существует');
    }

    try {
      let videoRoomData: {
        externalId: string;
        url: string;
        moderatorUrl: string;
      };

      switch (provider) {
        case VideoProvider.MY_OWN_CONFERENCE: {
          const webinarResponse = await this.myOwnConferenceService.createWebinar({
            name: event.title,
            start: this.myOwnConferenceService.formatDateForAPI(event.datetimeStart),
            duration: event.durationMinutes,
          });

          videoRoomData = {
            externalId: webinarResponse.alias,
            url: webinarResponse.webinarLink,
            moderatorUrl: webinarResponse.mainModeratorLink,
          };
          break;
        }

        case VideoProvider.TELEMOST:
          throw new BadRequestException('Интеграция с Telemost пока не реализована');

        case VideoProvider.JITSI: {
          const { url, roomName } = this.buildJitsiRoom(event_id);
          videoRoomData = { externalId: roomName, url, moderatorUrl: url };
          break;
        }

        default:
          throw new BadRequestException(`Провайдер ${provider} не поддерживается`);
      }

      const videoRoom = this.videoRoomRepository.create({
        eventId: event_id,
        provider,
        url: videoRoomData.url,
        externalId: videoRoomData.externalId,
        moderatorUrl: videoRoomData.moderatorUrl,
        expiresAt: new Date(event.datetimeEnd.getTime() + 24 * 60 * 60 * 1000),
      });

      const savedVideoRoom = await this.videoRoomRepository.save(videoRoom);

      return {
        url: savedVideoRoom.url,
        provider: savedVideoRoom.provider,
        expires_at: savedVideoRoom.expiresAt.toISOString(),
      };
    } catch (error) {
      this.logger.error(`Failed to create video room with provider ${provider}`, error);
      throw new BadRequestException(
        `Не удалось создать видеокомнату: ${error instanceof Error ? error.message : 'Неизвестная ошибка'}`
      );
    }
  }

  async getEventsFeed(query: EventsFeedQueryDto, userId?: string): Promise<EventsFeedResponseDto> {
    const { page, limit, type, mentor_id, include_past, tag, category } = query;
    const skip = (page - 1) * limit;

    if (page < 1) {
      throw new BadRequestException('invalid_page');
    }

    if (limit < 1 || limit > 100) {
      throw new BadRequestException('invalid_limit');
    }

    const now = new Date();

    let qb = this.eventsRepository
      .createQueryBuilder('event')
      .leftJoinAndSelect('event.mentor', 'mentor')
      .leftJoinAndSelect('event.userEvents', 'userEvents')
      .where('event.status IN (:...statuses)', {
        statuses: include_past
          ? [EventStatus.SCHEDULED, EventStatus.ACTIVE, EventStatus.ENDED]
          : [EventStatus.SCHEDULED, EventStatus.ACTIVE],
      })
      .andWhere(PUBLIC_EVENT_REVIEW)
      .andWhere('event.isBlocked = false')
      .andWhere('mentor.isBlocked = false')
      .andWhere('mentor.deletedAt IS NULL');

    if (!include_past) qb = qb.andWhere('event.datetimeStart > :now', { now });
    if (mentor_id) qb = qb.andWhere('event.mentorId = :mentor_id', { mentor_id });
    if (tag) qb = qb.andWhere(':tag = ANY(event.tags)', { tag });
    if (category) qb = qb.andWhere('event.category = :category', { category });

    if (type) {
      qb = qb.andWhere('event.type = :type', { type });
    } else {
      // By default only show standalone events in the public feed
      qb = qb.andWhere('event.type = :type', { type: EventType.STANDALONE });
    }

    if (userId && !mentor_id) {
      qb = qb.andWhere('event.mentorId != :userId', { userId });
    }

    const [events, total] = await qb
      .orderBy('event.datetimeStart', 'DESC', 'NULLS LAST')
      .addOrderBy('event.id', 'ASC')
      .skip(skip)
      .take(limit)
      .getManyAndCount();

    let userEventsMap = new Map<string, { isRegistered: boolean; isPaid: boolean }>();

    if (userId && events.length) {
      const userEvents = await this.userEventRepository
        .createQueryBuilder('userEvent')
        .leftJoinAndSelect('userEvent.event', 'event')
        .where('userEvent.userId = :userId', { userId })
        .andWhere('userEvent.eventId IN (:...eventIds)', {
          eventIds: events.map((e) => e.id),
        })
        .getMany();

      userEventsMap = userEvents.reduce((map, userEvent) => {
        map.set(userEvent.event.id, {
          isRegistered: this.isUserRegistered(userEvent),
          isPaid: this.isUserPaid(userEvent),
        });
        return map;
      }, new Map<string, { isRegistered: boolean; isPaid: boolean }>());
    }

    const items: EventFeedItemDto[] = events.map((event) => {
      const timeToEvent = this.calculateTimeToEvent(event.datetimeStart);

      const mentor: MentorDto = {
        id: event.mentor.id,
        name: event.mentor.fullName,
        avatarUrl: event.mentor.avatarUrl,
        bio: event.mentor.bio,
      };

      const baseItem: EventFeedItemDto = {
        ...eventSeo(event),
        id: event.id,
        title: event.title,
        description: event.description,
        datetimeStart: event.datetimeStart.toISOString(),
        timeToEvent,
        durationMinutes: event.durationMinutes,
        coverUrl: event.coverUrl,
        category: event.category,
        topic: event.topic,
        tags: event.tags ?? [],
        price: Number(event.price),
        mentor,
        status: event.status,
      };

      if (userId) {
        const userEventInfo = userEventsMap.get(event.id);
        return {
          ...baseItem,
          isRegistered: userEventInfo?.isRegistered || false,
          isPaid: userEventInfo?.isPaid || false,
        };
      }

      return baseItem;
    });

    const pagination: PaginationDto = {
      page,
      limit,
      total,
      hasNext: page * limit < total,
    };

    return {
      items,
      pagination,
    };
  }

  async getMyEvents(query: MyEventsQueryDto, userId: string): Promise<MyEventsResponseDto> {
    const { role, filter, time, page, per_page } = query;

    if (page < 1) {
      throw new BadRequestException('Некорректный номер страницы');
    }

    if (per_page < 1 || per_page > 100) {
      throw new BadRequestException('Некорректное количество элементов на странице');
    }

    const skip = (page - 1) * per_page;

    const currentUser = await this.usersRepository.findOne({
      where: { id: userId },
    });

    if (!currentUser) {
      throw new NotFoundException('Пользователь не найден');
    }

    // For tutor mode, the user must have the tutor role.
    // For student mode we allow any authenticated user — since registration is now
    // open to all roles, any user may have participations to view.
    if (role === 'tutor' && !currentUser.roles.includes('tutor')) {
      throw new BadRequestException('Указанная роль не соответствует ролям пользователя');
    }

    const now = new Date();

    let queryBuilder = this.eventsRepository
      .createQueryBuilder('event')
      .leftJoinAndSelect('event.mentor', 'mentor')
      .leftJoinAndSelect('event.session', 'session')
      .leftJoinAndSelect('session.student', 'student')
      .where('(event.datetimeStart IS NOT NULL OR (event.mentorId = :viewerId AND event.status = :draft))', { viewerId: userId, draft: EventStatus.DRAFT });

    this.logger.log(
      `getMyEvents userId=${userId} role=${role} filter=${filter} time=${time} page=${page} per_page=${per_page}`
    );

    if (role === 'tutor') {
      // Use raw SQL to avoid TypeORM partial-select hydration quirks
      const [mentorRaw, regRaw, sessRaw] = await Promise.all([
        // Path 1: events this user created as mentor
        this.eventsRepository.query(
          `SELECT id FROM events WHERE mentor_id = $1 AND (datetime_start IS NOT NULL OR status = 'draft')`,
          [userId]
        ) as Promise<{ id: string }[]>,

        // Path 2: events this user is registered for as a participant
        this.userEventRepository.query(
          `SELECT event_id FROM user_events WHERE user_id = $1 AND status IN ('registered', 'attended', 'pending')`,
          [userId]
        ) as Promise<{ event_id: string }[]>,

        // Path 3: SESSION_BASED events where this user is the session's student
        this.eventsRepository.query(
          `SELECT e.id FROM events e INNER JOIN sessions s ON s.id = e.session_id WHERE s.student_id = $1 AND e.datetime_start IS NOT NULL`,
          [userId]
        ) as Promise<{ id: string }[]>,
      ]);

      const allEventIds = [
        ...new Set([
          ...mentorRaw.map((r) => r.id),
          ...regRaw.map((r) => r.event_id),
          ...sessRaw.map((r) => r.id),
        ]),
      ];

      this.logger.log(
        `getMyEvents tutor ${userId}: mentor=${mentorRaw.length} reg=${regRaw.length} sess=${sessRaw.length} total=${allEventIds.length}`
      );

      if (allEventIds.length === 0) {
        return { data: [], pagination: { page, per_page, total: 0 } };
      }

      queryBuilder = queryBuilder.andWhere('event.id IN (:...allEventIds)', { allEventIds });
    } else if (role === 'student') {
      queryBuilder = queryBuilder
        .innerJoin('event.userEvents', 'myUserEvents')
        .andWhere('myUserEvents.userId = :userId', { userId })
        .andWhere('myUserEvents.status IN (:...statuses)', {
          statuses: [ParticipationStatus.REGISTERED, ParticipationStatus.ATTENDED, ParticipationStatus.PENDING],
        });
    } else {
      throw new BadRequestException('Некорректная роль');
    }

    if (filter === MyEventsFilter.EVENTS) {
      queryBuilder = queryBuilder.andWhere('event.type = :type', {
        type: EventType.STANDALONE,
      });
    } else if (filter === MyEventsFilter.PERSONAL) {
      queryBuilder = queryBuilder.andWhere('event.type = :type', {
        type: EventType.SESSION_BASED,
      });
    }

    if (time === MyEventsTimeFilter.UPCOMING) {
      queryBuilder = queryBuilder.andWhere('event.datetimeStart >= :now', { now });
    } else if (time === MyEventsTimeFilter.PAST) {
      queryBuilder = queryBuilder.andWhere('event.datetimeStart < :now', { now });
    }

    const sortDirection = time === MyEventsTimeFilter.PAST ? 'DESC' : 'ASC';
    queryBuilder = queryBuilder.orderBy('event.datetimeStart', sortDirection);

    const [events, total] = await queryBuilder.skip(skip).take(per_page).getManyAndCount();

    this.logger.log(
      `getMyEvents ${role} ${userId}: main query returned ${events.length} events (total=${total}), ` +
      `with_mentor=${events.filter((e) => !!e.mentor).length}, without_mentor=${events.filter((e) => !e.mentor).length}, ` +
      `types=${JSON.stringify(events.map((e) => e.type))}`
    );

    // For tutor role: load participant counts in one query
    let participantCountMap: Map<string, number> = new Map();
    if (role === 'tutor' && events.length > 0) {
      const eventIds = events.map((e) => e.id);
      const counts = await this.userEventRepository
        .createQueryBuilder('ue')
        .select('ue.eventId', 'eventId')
        .addSelect('COUNT(ue.id)', 'count')
        .where('ue.eventId IN (:...eventIds)', { eventIds })
        .andWhere('ue.status IN (:...statuses)', {
          statuses: [ParticipationStatus.REGISTERED, ParticipationStatus.ATTENDED],
        })
        .groupBy('ue.eventId')
        .getRawMany<{ eventId: string; count: string }>();
      participantCountMap = new Map(counts.map((r) => [r.eventId, Number(r.count)]));
    }

    const data: MyEventItemDto[] = events
      .filter(event => event.datetimeStart || (event.mentorId === userId && event.status === EventStatus.DRAFT))
      .map((event) => {
        if (!event.mentor) {
          this.logger.warn(`getMyEvents: event ${event.id} has no mentor loaded (mentorId=${event.mentorId})`);
        }
        const teacher: UserInfoDto = event.mentor
          ? {
              id: event.mentor.id,
              name: event.mentor.fullName || event.mentor.email.split('@')[0],
              avatar: event.mentor.avatarUrl,
            }
          : {
              id: event.mentorId,
              name: 'Наставник',
              avatar: null,
            };

        let student: UserInfoDto | undefined;
        if (event.type === EventType.SESSION_BASED && event.session?.student) {
          student = {
            id: event.session.student.id,
            name: event.session.student.fullName || event.session.student.email.split('@')[0],
            avatar: event.session.student.avatarUrl,
          };
        }

        const time_left = this.calculateTimeLeft(event.datetimeStart);

        return {
          id: event.id,
          title: event.title,
          type: event.type,
          category: event.category,
          cover_url: event.coverUrl,
          teacher,
          ...(student && { student }),
          start_at: event.datetimeStart?.toISOString() ?? null,
          price: Number(event.price),
          time_left,
          status: event.status,
          slug: event.slug,
          is_owner: event.mentorId === userId,
          ...(event.mentorId === userId && { publication: eventPublication(event) }),
          ...(role === 'tutor' && {
            participants_count: participantCountMap.get(event.id) ?? 0,
            max_participants: event.maxParticipants ?? null,
          }),
        };
      });

    const pagination: MyEventsPaginationDto = {
      page,
      per_page,
      total,
    };

    return {
      data,
      pagination,
    };
  }

  async getEventWithParticipants(
    eventId: string,
    userId?: string,
    accountOnly = false,
  ): Promise<EventWithParticipantsDto> {
    const uuid = eventId.match(EVENT_UUID_SUFFIX)?.[0];
    const event = await this.eventsRepository.findOne({
      where: uuid ? { id: uuid } : [{ slug: eventId }, { slugAliases: Raw(alias => `:slug = ANY(${alias})`, { slug: eventId }) }],
      relations: [
        'mentor',
        'session',
        'session.student',
        'videoRoom',
        'userEvents',
        'userEvents.user',
      ],
    });

    if (!event) {
      throw new NotFoundException('Событие не найдено');
    }

    eventId = event.id;

    const isOwner = !!userId && event.mentorId === userId;
    const isParticipant = !!userId && (
      event.session?.student?.id === userId ||
      event.userEvents?.some(row => row.user?.id === userId)
    );
    const isPublic = isPublicEvent(event);
    if ((!isPublic || accountOnly) && !isOwner && !isParticipant) {
      throw new NotFoundException('Событие не найдено');
    }

    const participantsData = isOwner ? await this.getEventParticipants(eventId) : [];

    let currentUserParticipation: {
      is_registered: boolean;
      is_paid: boolean;
      status: string;
      payment_status: string;
      created_at: string;
    } | null = null;

    if (userId) {
      const userEvent = await this.userEventRepository.findOne({
        where: { eventId, userId },
      });

      if (userEvent) {
        currentUserParticipation = {
          is_registered: true,
          is_paid: userEvent.paymentStatus === PaymentStatus.PAID,
          status: userEvent.status,
          payment_status: userEvent.paymentStatus,
          created_at: userEvent.createdAt.toISOString(),
        };
      }
    }

    const canJoin = this.checkIfUserCanJoin(event, userId);

    const timeToEvent = event.datetimeStart
      ? this.calculateTimeToEventWithText(event.datetimeStart)
      : null;

    const registeredCount = await this.getRegisteredParticipantsCount(eventId);

    const paidRegistrationsCount = await this.userEventRepository.count({
      where: { eventId, paymentStatus: PaymentStatus.PAID },
    });

    return {
      ...eventSeo(event),
      noindex: event.noindex || !isPublic,
      is_public: isPublic,
      is_owner: isOwner,
      ...(isOwner && { publication: eventPublication(event) }),
      id: event.id,
      title: event.title,
      description: event.description || '',
      type: event.type,
      mentor: {
        id: event.mentor.id,
        name: event.mentor.fullName || event.mentor.email.split('@')[0],
        avatar: event.mentor.avatarUrl,
        bio: event.mentor.bio,
      },
      ...(event.type === EventType.SESSION_BASED &&
        event.session && {
          session: {
            id: event.session.id,
            student: {
              id: event.session.student.id,
              name: event.session.student.fullName || event.session.student.email.split('@')[0],
              avatar: event.session.student.avatarUrl,
            },
            status: event.session.status,
          },
        }),
      datetime_start: event.datetimeStart ? event.datetimeStart.toISOString() : null,
      datetime_end: event.datetimeEnd ? event.datetimeEnd.toISOString() : null,
      duration_minutes: event.durationMinutes,
      price: Number(event.price),
      platform_fee: Number(event.platformFee),
      mentor_revenue: Number(event.mentorRevenue),
      max_participants: event.maxParticipants,
      registered_count: registeredCount,
      paid_registrations_count: paidRegistrationsCount,
      has_paid_registrations: paidRegistrationsCount > 0,
      hasPaidRegistrations: paidRegistrationsCount > 0,
      paidRegistrationsCount,
      status: event.status,
      category: event.category,
      tags: event.tags ?? [],
      cover_url: event.coverUrl,
      recording_url: event.recordingUrl,
      admin_moderation_comment: isOwner ? event.adminModerationComment ?? null : null,
      ...(event.videoRoom && (isOwner || canJoin) && {
        video_room: {
          id: event.videoRoom.id,
          url: event.videoRoom.url,
          moderator_url: isOwner ? event.videoRoom.moderatorUrl : null,
          provider: event.videoRoom.provider,
        },
      }),
      participants: participantsData,
      ...(currentUserParticipation && { current_user_participation: currentUserParticipation }),
      can_join: canJoin,
      time_to_event: timeToEvent,
    };
  }

  async cancelRegistration(
    eventId: string,
    userId: string
  ): Promise<CancelRegistrationResponseDto> {
    const event = await this.eventsRepository.findOne({
      where: { id: eventId },
      relations: ['mentor', 'userEvents', 'userEvents.user'],
    });

    if (!event) {
      throw new NotFoundException('Событие не найдено');
    }

    const userEvent = await this.userEventRepository.findOne({
      where: {
        eventId,
        userId,
        status: In([ParticipationStatus.REGISTERED, ParticipationStatus.PENDING]),
      },
      relations: ['user'],
    });

    if (!userEvent) {
      throw new BadRequestException('Вы не записаны на это событие или запись уже отменена');
    }

    const user = await this.usersRepository.findOne({
      where: { id: userId },
    });

    if (!user) {
      throw new NotFoundException('Пользователь не найден');
    }

    const now = new Date();
    if (event.datetimeStart && event.datetimeStart <= now) {
      throw new BadRequestException('Нельзя отменить запись на событие после его начала');
    }

    if (event.status === EventStatus.CANCELLED) {
      throw new BadRequestException('Событие уже отменено');
    }

    const previousStatus = userEvent.status;
    const previousPaymentStatus = userEvent.paymentStatus;

    userEvent.status = ParticipationStatus.CANCELLED;
    userEvent.updatedAt = new Date();

    await this.userEventRepository.save(userEvent);

    // --- Refund logic ---
    const REFUND_WINDOW_HOURS = 24;
    const hoursUntilEvent = event.datetimeStart
      ? (event.datetimeStart.getTime() - now.getTime()) / 3_600_000
      : Infinity;

    const wasAlreadyPaid = previousPaymentStatus === PaymentStatus.PAID;
    const isRefundable = wasAlreadyPaid && hoursUntilEvent >= REFUND_WINDOW_HOURS;
    const isWithin24h = wasAlreadyPaid && hoursUntilEvent < REFUND_WINDOW_HOURS;

    let refunded = false;
    let refundId: string | undefined;

    if (isRefundable) {
      try {
        const result = await this.paymentsService.refundEventPayment(userEvent.id);
        refunded = true;
        refundId = result.refundId;
      } catch (refundError) {
        // Refund failure must not block the cancellation — log and continue
        this.logger.error(`Refund failed for userEvent ${userEvent.id}`, refundError);
      }
    }

    // Run notifications in background — do not block the response
    const capturedPreviousStatus = previousStatus;
    const capturedPreviousPaymentStatus = previousPaymentStatus;
    const capturedUserEventUser = userEvent.user;
    setImmediate(() => {
      (async () => {
        try {
          await this.sendCancellationNotifications(
            event,
            capturedUserEventUser,
            capturedPreviousStatus,
            capturedPreviousPaymentStatus,
            refunded
          );
        } catch (error) {
          this.logger.error('Failed to send cancellation notifications', error);
        }

        if (event.type === EventType.SESSION_BASED) {
          try {
            await this.handleSessionBasedEventCancellation(event, userId);
          } catch (error) {
            this.logger.error('Failed to handle session-based event cancellation', error);
          }
        }
      })();
    });

    return {
      success: true,
      message: refunded
        ? 'Запись отменена. Средства будут возвращены в течение 1–3 рабочих дней.'
        : 'Запись на событие успешно отменена',
      cancelled_at: userEvent.updatedAt.toISOString(),
      refunded,
      ...(refundId && { refund_id: refundId }),
      ...(isWithin24h && {
        no_refund_reason: 'Отмена менее чем за 24 часа до события — возврат средств не производится.',
      }),
    };
  }

  private async sendCancellationNotifications(
    event: Event,
    student: User,
    previousStatus: ParticipationStatus,
    previousPaymentStatus: PaymentStatus,
    refunded = false
  ): Promise<void> {
    try {
      await this.sendCancellationNotificationToMentor(event, student, previousStatus);

      await this.sendCancellationConfirmationToStudent(event, student, previousPaymentStatus, refunded);

      this.logger.log(`Cancellation notifications sent for event ${event.id}`);
    } catch (error) {
      this.logger.error('Failed to send cancellation notifications:', error);
    }
  }

  private async sendCancellationNotificationToMentor(
    event: Event,
    student: User,
    previousStatus: ParticipationStatus
  ): Promise<void> {
    try {
      const mentor = await this.usersRepository.findOne({
        where: { id: event.mentorId },
      });

      if (!mentor || !mentor.email) {
        this.logger.warn('Mentor not found or has no email for cancellation notification');
        return;
      }

      const studentName = student.fullName || student.email.split('@')[0];
      const formattedDate = event.datetimeStart
        ? new Date(event.datetimeStart).toLocaleString('ru-RU', {
            weekday: 'long',
            year: 'numeric',
            month: 'long',
            day: 'numeric',
            hour: '2-digit',
            minute: '2-digit',
            timeZone: 'Europe/Moscow',
          })
        : 'не указано';

      await this.emailService.sendMentorCancellationNotification(
        mentor.email,
        mentor.fullName || mentor.email.split('@')[0],
        event.title,
        studentName,
        student.email,
        formattedDate,
        previousStatus
      );

      this.logger.log(`Cancellation notification sent to mentor ${mentor.email}`);
    } catch (error) {
      this.logger.error('Failed to send cancellation notification to mentor:', error);
    }
  }

  private async sendCancellationConfirmationToStudent(
    event: Event,
    student: User,
    previousPaymentStatus: PaymentStatus,
    refunded = false
  ): Promise<void> {
    try {
      if (!student.email) {
        this.logger.warn('Student has no email for cancellation confirmation');
        return;
      }

      const mentorName = event.mentor.fullName || event.mentor.email.split('@')[0];
      const formattedDate = event.datetimeStart
        ? new Date(event.datetimeStart).toLocaleString('ru-RU', {
            weekday: 'long',
            year: 'numeric',
            month: 'long',
            day: 'numeric',
            hour: '2-digit',
            minute: '2-digit',
            timeZone: 'Europe/Moscow',
          })
        : 'не указано';

      await this.emailService.sendStudentCancellationConfirmation(
        student.email,
        student.fullName || student.email.split('@')[0],
        event.title,
        mentorName,
        formattedDate,
        event.price,
        refunded
      );

      this.logger.log(`Cancellation confirmation sent to student ${student.email}`);
    } catch (error) {
      this.logger.error('Failed to send cancellation confirmation to student:', error);
    }
  }

  private async handleSessionBasedEventCancellation(event: Event, userId: string): Promise<void> {
    try {
      const session = await this.sessionRepository.findOne({
        where: { id: event.sessionId },
      });

      if (!session) {
        this.logger.warn(`Session not found for event ${event.id}`);
        return;
      }

      if (session.studentId !== userId) {
        this.logger.warn(`Student ${userId} is not the owner of session ${session.id}`);
        return;
      }

      this.logger.log(`Session ${session.id} marked as cancelled for event ${event.id}`);
    } catch (error) {
      this.logger.error('Failed to handle session-based event cancellation:', error);
    }
  }

  private async getEventParticipants(eventId: string): Promise<ParticipantDto[]> {
    const userEvents = await this.userEventRepository.find({
      where: { eventId },
      relations: ['user'],
      order: { createdAt: 'ASC' },
    });

    return userEvents.map((userEvent) => ({
      id: userEvent.user.id,
      name: userEvent.user.fullName || userEvent.user.email.split('@')[0],
      avatar: userEvent.user.avatarUrl,
      email: userEvent.user.email,
      status: userEvent.status,
      payment_status: userEvent.paymentStatus,
      registered_at: userEvent.createdAt.toISOString(),
    }));
  }

  private buildJitsiRoom(eventId: string): { url: string; roomName: string } {
    const base = this.configService.get<string>('JITSI_BASE_URL', DEFAULT_JITSI_BASE_URL);
    const roomName = `platforma-${eventId.replace(/-/g, '')}`;
    return { roomName, url: `${base}/${roomName}` };
  }

  private checkIfUserCanJoin(event: Event, userId?: string): boolean {
    const now = new Date();

    if (event.status !== EventStatus.SCHEDULED && event.status !== EventStatus.ACTIVE) {
      return false;
    }

    if (!event.datetimeStart) {
      return false;
    }

    const fifteenMinutesBefore = new Date(event.datetimeStart.getTime() - 15 * 60 * 1000);
    const isWithinTimeWindow = now >= fifteenMinutesBefore && now <= event.datetimeEnd;

    if (!isWithinTimeWindow) {
      return false;
    }

    if (userId) {
      if (event.mentorId === userId) {
        return true;
      }
      return true;
    }

    return false;
  }

  private calculateTimeToEventWithText(
    datetimeStart: Date
  ): { days: number; hours: number; minutes: number; text: string } | null {
    if (!datetimeStart) {
      return null;
    }

    const now = new Date();
    const start = new Date(datetimeStart);

    if (start <= now) {
      return null;
    }

    const deltaMs = start.getTime() - now.getTime();
    const deltaSeconds = Math.floor(deltaMs / 1000);

    const days = Math.floor(deltaSeconds / 86400);
    const hours = Math.floor((deltaSeconds % 86400) / 3600);
    const minutes = Math.floor((deltaSeconds % 3600) / 60);

    const text = this.formatTimeLeftText(days, hours, minutes);

    return {
      days,
      hours,
      minutes,
      text,
    };
  }

  private isUserRegistered(userEvent: UserEvent): boolean {
    return (
      userEvent.status === ParticipationStatus.REGISTERED ||
      userEvent.status === ParticipationStatus.ATTENDED
    );
  }

  private isUserPaid(userEvent: UserEvent): boolean {
    return userEvent.paymentStatus === PaymentStatus.PAID;
  }

  private calculateTimeToEvent(datetimeStart: Date): TimeToEventDto | null {
    const now = new Date();
    const start = new Date(datetimeStart);

    if (start <= now) return null;

    const deltaMs = start.getTime() - now.getTime();
    const deltaSeconds = Math.floor(deltaMs / 1000);

    const days = Math.floor(deltaSeconds / 86400);
    const hours = Math.floor((deltaSeconds % 86400) / 3600);
    const minutes = Math.floor((deltaSeconds % 3600) / 60);

    return {
      days,
      hours,
      minutes,
    };
  }

  private async autoRegisterStudentForSessionEvent(event: Event, session: Session): Promise<void> {
    try {
      const existingRegistration = await this.userEventRepository.findOne({
        where: {
          eventId: event.id,
          userId: session.studentId,
        },
      });

      if (existingRegistration) {
        this.logger.log(`Student ${session.studentId} already registered for event ${event.id}`);
        return;
      }

      const userEvent = this.userEventRepository.create({
        eventId: event.id,
        userId: session.studentId,
        status: ParticipationStatus.REGISTERED,
        paymentStatus: PaymentStatus.PAID,
      });

      await this.userEventRepository.save(userEvent);

      if (event.videoRoom?.externalId) {
        const student = await this.usersRepository.findOne({
          where: { id: session.studentId },
        });

        if (student) {
          try {
            await this.myOwnConferenceService.addAttendeeToWebinar(
              event.videoRoom.externalId,
              student.email,
              student.fullName || student.email.split('@')[0]
            );
            this.logger.log(`Student ${student.email} added to webinar room`);
          } catch (webinarError) {
            this.logger.error(
              'Failed to add student to webinar, but registration saved',
              webinarError
            );
          }
        }
      }

      this.logger.log(
        `Student ${session.studentId} auto-registered for session-based event ${event.id}`
      );
    } catch (error) {
      this.logger.error('Failed to auto-register student for session event', error);
    }
  }

  private calculateTimeLeft(datetimeStart: Date): TimeLeftDto | null {
    if (!datetimeStart) return null;

    const now = new Date();
    const start = new Date(datetimeStart);

    if (start <= now) return null;

    const deltaMs = start.getTime() - now.getTime();
    const deltaSeconds = Math.floor(deltaMs / 1000);

    const days = Math.floor(deltaSeconds / 86400);
    const hours = Math.floor((deltaSeconds % 86400) / 3600);
    const minutes = Math.floor((deltaSeconds % 3600) / 60);

    const text = this.formatTimeLeftText(days, hours, minutes);

    return {
      days,
      hours,
      minutes,
      text,
    };
  }

  private formatTimeLeftText(days: number, hours: number, minutes: number): string {
    const parts: string[] = [];

    if (days > 0) {
      parts.push(`${days} ${this.getRussianWord(days, ['день', 'дня', 'дней'])}`);
    }

    if (hours > 0) {
      parts.push(`${hours} ${this.getRussianWord(hours, ['час', 'часа', 'часов'])}`);
    }

    if (minutes > 0 || parts.length === 0) {
      parts.push(`${minutes} ${this.getRussianWord(minutes, ['минута', 'минуты', 'минут'])}`);
    }

    return `До события: ${parts.join(' ')}`;
  }
}
