import { COMMISSION_KEY, DEFAULT_COMMISSION_RATE } from '../payments/commission';
import { mentorSlug } from '../utils/mentor-slug';
import { EVENT_UUID_SUFFIX } from '../utils/event-slug';
import { UpdateEventSeoDto } from './dto/update-event-seo.dto';
import { eventSeo } from '../events/event-seo';
import {
  BadRequestException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, Repository } from 'typeorm';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import * as bcrypt from 'bcrypt';
import { User } from 'src/users/user.entity';
import { Event, EventStatus, EventType } from 'src/events/entities/event.entity';
import { TutorApplication } from './entities/tutor-application.entity';
import { PlatformSettings } from './entities/platform-settings.entity';
import { AdminLoginDto } from './dto/admin-login.dto';
import { GetApplicationsDto } from './dto/get-applications.dto';
import { JWT_SECRET } from 'src/utils/constants';
import { EmailService } from 'src/notifications/email.service';
import { AdminModerateEventDto } from './dto/moderate-event.dto';
import { SiteSettingsDto } from './dto/site-settings.dto';
import { normalizeTags } from 'src/utils/tags';

const SITE_SETTINGS_KEY = 'site_settings';

const ADMIN_TOKEN_TTL = '30d';

@Injectable()
export class AdminService {
  constructor(
    @InjectRepository(User)
    private usersRepository: Repository<User>,
    @InjectRepository(TutorApplication)
    private applicationsRepository: Repository<TutorApplication>,
    @InjectRepository(Event)
    private eventsRepository: Repository<Event>,
    @InjectRepository(PlatformSettings)
    private settingsRepository: Repository<PlatformSettings>,
    private jwtService: JwtService,
    private configService: ConfigService,
    private emailService: EmailService
  ) {}

  async login(dto: AdminLoginDto): Promise<{ token: string }> {
    const user = await this.usersRepository.findOne({ where: { email: dto.email } });

    if (!user || !user.roles?.includes('admin')) {
      throw new UnauthorizedException('Неверный логин или пароль');
    }

    const isPasswordValid = await bcrypt.compare(dto.password, user.passwordHash);
    if (!isPasswordValid) {
      throw new UnauthorizedException('Неверный логин или пароль');
    }

    const secret = this.configService.get<string>('JWT_SECRET') ?? JWT_SECRET;
    const token = this.jwtService.sign(
      { sub: user.id, email: user.email, role: 'admin' },
      { secret, expiresIn: ADMIN_TOKEN_TTL }
    );

    return { token };
  }

  async getApplications(dto: GetApplicationsDto) {
    const page = dto.page ?? 1;
    const perPage = dto.per_page ?? 20;
    const skip = (page - 1) * perPage;

    const where = dto.status ? { status: dto.status } : {};

    const [items, total] = await this.applicationsRepository.findAndCount({
      where,
      relations: ['user'],
      order: { createdAt: 'DESC' },
      skip,
      take: perPage,
    });

    const mapped = items.map((app) => ({
      id: app.id,
      status: app.status,
      createdAt: app.createdAt,
      rejectionReason: app.rejectionReason,
      user: {
        id: app.user.id,
        fullName: app.user.fullName,
        email: app.user.email,
        phone: app.user.phone,
        bio: app.user.bio,
        specialization: app.user.specialization,
        avatarUrl: app.user.avatarUrl,
      },
    }));

    return {
      items: mapped,
      pagination: { total },
    };
  }

  async approveApplication(id: string): Promise<void> {
    await this.decideApplication(id, 'approved');
  }

  async rejectApplication(id: string, reason?: string): Promise<void> {
    await this.decideApplication(id, 'rejected', reason);
  }

  private async decideApplication(id: string, status: 'approved' | 'rejected', reason?: string) {
    const email = await this.applicationsRepository.manager.transaction(async manager => {
      const application = await manager.findOne(TutorApplication, {
        where: { id }, lock: { mode: 'pessimistic_write' },
      });
      if (!application) throw new NotFoundException('Заявка не найдена');
      const changed = application.status !== status;
      application.status = status;
      application.rejectionReason = reason ?? null;
      application.notificationDueAt = null;
      await manager.save(application);
      const user = await manager.findOneByOrFail(User, { id: application.userId });
      if (status === 'approved') {
        user.roles = [...new Set([...(user.roles ?? []), 'student' as const, 'tutor' as const])];
        if (!user.mentorSlug) {
          // Serialize only first-time approvals, including namesakes.
          await manager.query("SELECT pg_advisory_xact_lock(hashtext('mentor_slug'))");
          const rows = await manager.query('SELECT mentor_slug FROM users WHERE mentor_slug IS NOT NULL');
          user.mentorSlug = mentorSlug(user.fullName, new Set(rows.map(row => row.mentor_slug)));
        }
        await manager.save(user);
      }
      return changed ? user.email : null;
    });
    if (!email) return;
    if (status === 'approved') {
      await this.emailService.sendAccountNotice(email, 'Заявка наставника одобрена',
        'Теперь вы можете создавать события и открывать запись на личные консультации.');
    } else {
      await this.emailService.sendAccountNotice(email, 'Заявка наставника отклонена',
        reason?.trim() ? 'Причина отказа — ' + reason.trim() : 'Ваша заявка на роль наставника отклонена.');
    }
  }

  // ── Platform commission ──────────────────────────────────────────────────

  async getPlatformCommission(): Promise<{ commissionRate: number }> {
    const row = await this.settingsRepository.findOne({ where: { key: COMMISSION_KEY } });
    return { commissionRate: row ? Number(row.value) : DEFAULT_COMMISSION_RATE };
  }

  async setPlatformCommission(rate: number): Promise<void> {
    if (rate < 0 || rate > 100) throw new BadRequestException('Комиссия должна быть от 0 до 100');
    const previous = (await this.getPlatformCommission()).commissionRate;
    await this.settingsRepository.upsert({ key: COMMISSION_KEY, value: String(rate) }, ['key']);
    if (previous === rate) return;
    const users = await this.usersRepository.find({
      select: { email: true, roles: true }, where: { commissionRate: IsNull() },
    });
    const tutors = users.filter(user => user.roles?.includes('tutor'));
    for (let i = 0; i < tutors.length; i += 5) {
      await Promise.all(tutors.slice(i, i + 5).map(user =>
        this.notifyCommission(user.email, previous, rate)));
    }
  }

  private async notifyCommission(email: string, before: number, after: number) {
    if (before === after) return;
    await this.emailService.sendAccountNotice(email,
      after < before ? 'Комиссия снижена' : 'Комиссия повышена',
      `Комиссия платформы для вас изменилась с ${before}% до ${after}%.`);
  }

  // ── Настройки сайта (навигация/баннер/партнёры/рубрикатор) ───────────────
  // Один JSON-блоб в том же key/value platform_settings — своих таблиц под
  // это не заводили. Пустые массивы/поля означают "админ ещё не менял" —
  // фронтенд в этом случае показывает свои дефолты (см. constants/topics.ts
  // и захардкоженные NAV_ITEMS/FRIENDS на фронте).
  async getSiteSettings(): Promise<SiteSettingsDto> {
    const row = await this.settingsRepository.findOne({ where: { key: SITE_SETTINGS_KEY } });
    if (!row) return { navItems: [], banner: {}, articleBanner: {}, partners: [], topics: [], aboutUs: {}, pageSeo: [] };
    try {
      const parsed = JSON.parse(row.value) as SiteSettingsDto;
      return {
        navItems: parsed.navItems ?? [],
        banner: parsed.banner ?? {},
        articleBanner: parsed.articleBanner ?? {},
        partners: parsed.partners ?? [],
        topics: parsed.topics ?? [],
        aboutUs: parsed.aboutUs ?? {},
        pageSeo: parsed.pageSeo ?? [],
      };
    } catch {
      return { navItems: [], banner: {}, articleBanner: {}, partners: [], topics: [], aboutUs: {}, pageSeo: [] };
    }
  }

  async setSiteSettings(dto: SiteSettingsDto): Promise<SiteSettingsDto> {
    const current = await this.getSiteSettings();
    const merged: SiteSettingsDto = {
      navItems: dto.navItems ?? current.navItems,
      banner: dto.banner ?? current.banner,
      articleBanner: dto.articleBanner ?? current.articleBanner,
      partners: dto.partners ?? current.partners,
      topics: dto.topics ?? current.topics,
      aboutUs: dto.aboutUs ?? current.aboutUs,
      pageSeo: dto.pageSeo ?? current.pageSeo ?? [],
    };
    await this.settingsRepository.upsert(
      { key: SITE_SETTINGS_KEY, value: JSON.stringify(merged) },
      ['key']
    );
    return merged;
  }

  // ── Tutor-specific commission ────────────────────────────────────────────

  async setTutorCommission(userId: string, rate: number | null): Promise<void> {
    const user = await this.usersRepository.findOne({ where: { id: userId } });
    if (!user) throw new NotFoundException('Пользователь не найден');
    if (!user.roles?.includes('tutor')) {
      const application = await this.applicationsRepository.findOne({
        where: { userId }, order: { createdAt: 'DESC' },
      });
      if (application?.status !== 'pending') throw new BadRequestException('Нет активной заявки наставника');
    }
    if (rate !== null && (rate < 0 || rate > 100))
      throw new BadRequestException('Комиссия должна быть от 0 до 100');
    const fallback = (await this.getPlatformCommission()).commissionRate;
    const previous = Number(user.commissionRate ?? fallback);
    user.commissionRate = rate;
    const saved = await this.usersRepository.save(user);
    await this.notifyCommission(user.email, previous, Number(saved.commissionRate ?? fallback));
  }

  // ── Tutor hashtags (см. utils/tags.ts) ──────────────────────────────────

  async setUserTags(userId: string, tags: string[]): Promise<void> {
    const user = await this.usersRepository.findOne({ where: { id: userId } });
    if (!user) throw new NotFoundException('Пользователь не найден');
    user.tags = normalizeTags(tags);
    await this.usersRepository.save(user);
  }

  // ── Block / unblock users ────────────────────────────────────────────────

  async getUsers(page: number, perPage: number, role?: string, search?: string) {    const skip = (page - 1) * perPage;
    const qb = this.usersRepository.createQueryBuilder('user').orderBy('user.createdAt', 'DESC');

    if (role) {
      qb.andWhere(':role = ANY(string_to_array(user.roles, \',\'))', { role });
    }
    if (search) {
      qb.andWhere('(user.email ILIKE :s OR user.fullName ILIKE :s)', { s: `%${search}%` });
    }

    const [items, total] = await qb.skip(skip).take(perPage).getManyAndCount();

    return {
      items: items.map((u) => ({
        id: u.id,
        email: u.email,
        fullName: u.fullName,
        roles: u.roles,
        isBlocked: u.isBlocked,
        commissionRate: u.commissionRate,
        createdAt: u.createdAt,
      })),
      pagination: { total, page, per_page: perPage },
    };
  }

  async getUserById(userId: string) {
    const user = await this.usersRepository.findOne({ where: { id: userId } });
    if (!user) throw new NotFoundException('Пользователь не найден');

    const { passwordHash: _, ...rest } = user;
    void _;

    const application = await this.applicationsRepository.findOne({
      where: { userId },
      order: { createdAt: 'DESC' },
    });

    return {
      ...rest,
      applicationStatus: application?.status ?? null,
      applicationId: application?.id ?? null,
      rejectionReason: application?.rejectionReason ?? null,
    };
  }

  async blockUser(userId: string): Promise<void> {
    const user = await this.usersRepository.findOne({ where: { id: userId } });
    if (!user) throw new NotFoundException('Пользователь не найден');
    if (user.roles?.includes('admin')) throw new BadRequestException('Нельзя заблокировать администратора');
    user.isBlocked = true;
    await this.usersRepository.save(user);
  }

  async unblockUser(userId: string): Promise<void> {
    const user = await this.usersRepository.findOne({ where: { id: userId } });
    if (!user) throw new NotFoundException('Пользователь не найден');
    user.isBlocked = false;
    await this.usersRepository.save(user);
  }

  // ── Block / unblock events ───────────────────────────────────────────────

  async getEvents(page: number, perPage: number, search?: string) {
    const skip = (page - 1) * perPage;
    const qb = this.eventsRepository
      .createQueryBuilder('event')
      .leftJoinAndSelect('event.mentor', 'mentor')
      .orderBy('event.createdAt', 'DESC');

    if (search) {
      qb.andWhere('event.title ILIKE :s', { s: `%${search}%` });
    }

    const [items, total] = await qb.skip(skip).take(perPage).getManyAndCount();

    return {
      items: items.map((e) => ({
        id: e.id,
        title: e.title,
        status: e.status,
        isBlocked: e.isBlocked,
        price: Number(e.price),
        datetimeStart: e.datetimeStart,
        mentor: e.mentor
          ? { id: e.mentor.id, fullName: e.mentor.fullName, email: e.mentor.email }
          : null,
        createdAt: e.createdAt,
      })),
      pagination: { total, page, per_page: perPage },
    };
  }

  async getEventById(eventId: string) {
    const event = await this.eventsRepository.findOne({
      where: { id: eventId },
      relations: ['mentor', 'videoRoom', 'userEvents', 'session'],
    });
    if (!event) throw new NotFoundException('Событие не найдено');

    const paidCount = event.userEvents?.filter((ue) => ue.paymentStatus === 'paid').length ?? 0;
    const registeredCount = event.userEvents?.filter((ue) =>
      ['registered', 'pending', 'attended'].includes(ue.status)
    ).length ?? 0;

    return {
      ...eventSeo(event),
      id: event.id,
      title: event.title,
      description: event.description,
      type: event.type,
      status: event.status,
      isBlocked: event.isBlocked,
      approvedAt: event.approvedAt,
      reviewState: event.reviewState,
      price: Number(event.price),
      platformFee: Number(event.platformFee),
      mentorRevenue: Number(event.mentorRevenue),
      maxParticipants: event.maxParticipants,
      durationMinutes: event.durationMinutes,
      datetimeStart: event.datetimeStart,
      datetimeEnd: event.datetimeEnd,
      coverUrl: event.coverUrl,
      category: event.category,
      tags: event.tags ?? [],
      recordingUrl: event.recordingUrl,
      sessionId: event.sessionId,
      createdAt: event.createdAt,
      updatedAt: event.updatedAt,
      mentor: event.mentor
        ? {
            id: event.mentor.id,
            fullName: event.mentor.fullName,
            email: event.mentor.email,
            avatarUrl: event.mentor.avatarUrl,
          }
        : null,
      videoRoom: event.videoRoom
        ? {
            id: event.videoRoom.id,
            provider: event.videoRoom.provider,
            url: event.videoRoom.url,
            moderatorUrl: event.videoRoom.moderatorUrl,
            externalId: event.videoRoom.externalId,
            isActive: event.videoRoom.isActive,
            expiresAt: event.videoRoom.expiresAt,
          }
        : null,
      participants: {
        total: registeredCount,
        paid: paidCount,
      },
    };
  }

  async approveEvent(id: string): Promise<Date> {
    const event = await this.eventsRepository.findOne({ where: { id }, relations: ['mentor'] });
    if (!event) throw new NotFoundException('Событие не найдено');
    if (event.approvedAt && event.reviewState !== 'pending') return event.approvedAt;
    if (event.isBlocked || event.reviewState === 'rejected' || event.type !== EventType.STANDALONE ||
        ![EventStatus.SCHEDULED, EventStatus.ACTIVE].includes(event.status)) {
      throw new BadRequestException('Это событие нельзя одобрить');
    }
    const approvedAt = new Date();
    const result = await this.eventsRepository.update(
      { id, approvedAt: IsNull(), isBlocked: false, status: event.status, reviewState: event.reviewState ?? IsNull() },
      { approvedAt, reviewState: 'approved', adminModerationComment: null });
    if (!result.affected) throw new BadRequestException('Событие изменилось. Обновите страницу.');
    await this.emailService.sendAccountNotice(event.mentor?.email, 'Событие одобрено',
      `Команда p(34) одобрила ваше событие «${event.title}».`);
    return approvedAt;
  }

  async rejectEvent(id: string, reason: string): Promise<void> {
    const comment = typeof reason === 'string' ? reason.trim() : '';
    if (!comment || comment.length > 2000) throw new BadRequestException('Укажите причину отклонения до 2000 символов');
    const event = await this.eventsRepository.findOne({ where: { id }, relations: ['mentor'] });
    if (!event) throw new NotFoundException('Событие не найдено');
    const result = await this.eventsRepository.update(
      { id, status: EventStatus.SCHEDULED, reviewState: 'pending' },
      { reviewState: 'rejected', status: EventStatus.DRAFT, adminModerationComment: comment },
    );
    if (!result.affected) throw new BadRequestException('Событие больше не находится на модерации');
    await this.emailService.sendAccountNotice(event.mentor?.email, 'Событие отклонено', comment);
  }

  async blockEvent(eventId: string): Promise<void> {
    await this.setEventBlocked(eventId, true);
  }

  async unblockEvent(eventId: string): Promise<void> {
    await this.setEventBlocked(eventId, false);
  }

  private async setEventBlocked(id: string, isBlocked: boolean) {
    const event = await this.eventsRepository.findOne({ where: { id }, relations: ['mentor'] });
    if (!event) throw new NotFoundException('Событие не найдено');
    const result = await this.eventsRepository.update({ id, isBlocked: !isBlocked }, { isBlocked });
    if (result.affected) await this.emailService.sendAccountNotice(event.mentor?.email,
      isBlocked ? 'Событие заблокировано' : 'Событие разблокировано',
      `Ваше событие «${event.title}» ${isBlocked ? 'заблокировано' : 'разблокировано'} администратором.`);
  }

  async updateEventSeo(id: string, dto: UpdateEventSeoDto) {
    const event = await this.eventsRepository.findOne({ where: { id }, relations: ['mentor'] });
    if (!event) throw new NotFoundException('Событие не найдено');
    if (dto.slug && EVENT_UUID_SUFFIX.test(dto.slug)) throw new BadRequestException('UUID-адреса зарезервированы для старых ссылок');
    if (dto.slug && dto.slug !== event.slug) {
      const conflict = await this.eventsRepository.createQueryBuilder('event')
        .where('(event.slug = :slug OR :slug = ANY(event.slugAliases)) AND event.id != :id', { slug: dto.slug, id }).getExists();
      if (conflict) throw new BadRequestException('Этот slug уже используется другим событием');
      event.slugAliases = [...new Set([...(event.slugAliases ?? []), event.slug])].filter(slug => slug !== dto.slug);
      event.slug = dto.slug;
    }
    const categoryChanged = dto.category !== undefined && dto.category !== event.category;
    const tagsChanged = dto.tags !== undefined && JSON.stringify(dto.tags) !== JSON.stringify(event.tags ?? []);
    if (dto.category !== undefined) event.category = dto.category;
    if (dto.tags !== undefined) event.tags = dto.tags;
    if (dto.meta_title !== undefined) event.metaTitle = dto.meta_title?.trim() || null;
    if (dto.meta_description !== undefined) event.metaDescription = dto.meta_description?.trim() || null;
    if (dto.og_image !== undefined) event.ogImage = dto.og_image?.trim() || null;
    if (dto.og_title !== undefined) event.ogTitle = dto.og_title?.trim() || null;
    if (dto.og_description !== undefined) event.ogDescription = dto.og_description?.trim() || null;
    if (dto.canonical_url !== undefined) event.canonicalUrl = dto.canonical_url?.trim() || null;
    if (dto.excerpt !== undefined) event.excerpt = dto.excerpt?.trim() || null;
    if (dto.cover_alt !== undefined) event.coverAlt = dto.cover_alt?.trim() || null;
    if (dto.noindex !== undefined) event.noindex = dto.noindex;
    if (dto.nofollow !== undefined) event.nofollow = dto.nofollow;
    if (dto.published_at) event.publishedAt = new Date(dto.published_at);
    try {
      const saved = await this.eventsRepository.save(event);
      if (event.mentor?.email && (categoryChanged || tagsChanged)) {
        const changes = [categoryChanged && 'Обновлён раздел.', tagsChanged && 'Обновлены теги.'];
        await this.emailService.sendAccountNotice(event.mentor.email, 'Правки к событию',
          [`Событие «${saved.title}»`, ...changes].filter(Boolean).join('\n'));
      }
      return { ...eventSeo(saved), category: saved.category, tags: saved.tags ?? [] };
    } catch (error) {
      if (error.code === '23505') throw new BadRequestException('Этот slug уже используется другим событием');
      throw error;
    }
  }

  async moderateEvent(eventId: string, dto: AdminModerateEventDto): Promise<Event> {
    const event = await this.eventsRepository.findOne({
      where: { id: eventId },
      relations: ['mentor'],
    });
    if (!event) throw new NotFoundException('Событие не найдено');

    const changes = {
      coverChanged: dto.coverUrl !== undefined && dto.coverUrl !== event.coverUrl,
      titleChanged: dto.title !== undefined && dto.title !== event.title,
      descriptionChanged: dto.description !== undefined && dto.description !== event.description,
    };

    const commentChanged = !!dto.comment && dto.comment !== event.adminModerationComment;
    const tagsChanged = dto.tags !== undefined && JSON.stringify(dto.tags) !== JSON.stringify(event.tags ?? []);
    if (dto.coverUrl !== undefined) event.coverUrl = dto.coverUrl;
    if (dto.title !== undefined) event.title = dto.title;
    if (dto.description !== undefined) event.description = dto.description;
    if (dto.tags !== undefined) event.tags = dto.tags;

    if (dto.comment !== undefined) event.adminModerationComment = dto.comment;

    const saved = await this.eventsRepository.save(event);

    if (event.mentor?.email && Object.values(changes).some(Boolean)) {
      await this.emailService.sendEventModerationEmail({
        email: event.mentor.email,
        tutorName: event.mentor.fullName ?? '',
        eventTitle: saved.title,
        changes,
        newCoverUrl: dto.coverUrl,
        comment: dto.comment,
      });
    } else if (event.mentor?.email && (commentChanged || tagsChanged)) {
      await this.emailService.sendAccountNotice(event.mentor.email, 'Правки к событию',
        [`Событие «${saved.title}»`, tagsChanged && 'Обновлены теги.', dto.comment].filter(Boolean).join('\n'));
    }

    return saved;
  }
}
