import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  UpdateDateColumn,
  ManyToOne,
  OneToOne,
  OneToMany,
  JoinColumn,
} from 'typeorm';
import { User } from '../../users/user.entity';
import { VideoRoom } from './video-room.entity';
import { UserEvent } from './user-event.entity';
import { Slot } from '../../slots/entities/slot.entity';
import { Session } from 'src/session/entities/session.entity';

/**
 * Postgres/TypeORM возвращает колонки типа `decimal` строкой (например "500.00"),
 * а не числом — иначе можно потерять точность у больших значений. Явно
 * приводим к number на чтении, чтобы код (и сравнения вроде `price !== x`)
 * работал с реальными числами, как и заявлено в типах TS ниже.
 */
const decimalTransformer = {
  to: (value?: number | null) => value,
  from: (value?: string | null) => (value === null || value === undefined ? value : parseFloat(value)),
};

export enum EventStatus {
  DRAFT = 'draft',
  SCHEDULED = 'scheduled',
  ACTIVE = 'active',
  ENDED = 'ended',
  CANCELLED = 'cancelled',
}

export enum EventType {
  STANDALONE = 'standalone',
  SESSION_BASED = 'session_based',
}

export enum EventCategory {
  BROADCAST = 'broadcast',
  LECTURE = 'lecture',
  MEDIATION = 'mediation',
  PRACTICES = 'practices',
  MEETING = 'meeting',
  DISCUSSION = 'discussion',
}

@Entity('events')
export class Event {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'varchar', length: 255 })
  title: string;

  @Column({ type: 'text', nullable: true })
  description: string;

  @ManyToOne(() => User, (user) => user.mentoredEvents)
  @JoinColumn({ name: 'mentor_id' })
  mentor: User;

  @Column({ name: 'mentor_id' })
  mentorId: string;

  @ManyToOne(() => Slot, (slot) => slot.events, { nullable: true })
  @JoinColumn({ name: 'slot_id' })
  slot: Slot;

  @Column({ name: 'slot_id', nullable: true })
  slotId: string;

  @Column({ type: 'timestamptz', name: 'datetime_start', nullable: true })
  datetimeStart: Date;

  @Column({ type: 'timestamptz', name: 'datetime_end', nullable: true })
  datetimeEnd: Date;

  @Column({ type: 'int', name: 'duration_minutes' })
  durationMinutes: number;

  @Column({ type: 'decimal', precision: 10, scale: 2, default: 0, transformer: decimalTransformer })
  price: number;

  @Column({ type: 'decimal', precision: 10, scale: 2, name: 'platform_fee', default: 0, transformer: decimalTransformer })
  platformFee: number;

  @Column({ type: 'decimal', precision: 10, scale: 2, name: 'mentor_revenue', default: 0, transformer: decimalTransformer })
  mentorRevenue: number;

  @Column({ type: 'int', name: 'max_participants', default: 30 })
  maxParticipants: number;

  @OneToOne(() => VideoRoom, (videoRoom) => videoRoom.event, {
    cascade: true,
    eager: true,
  })
  videoRoom: VideoRoom;

  @Column({ name: 'video_room_id', nullable: true })
  videoRoomId: string;

  @Column({
    type: 'enum',
    enum: EventStatus,
    default: EventStatus.DRAFT,
  })
  status: EventStatus;

  @Column({ type: 'varchar', nullable: true, name: 'recording_url' })
  recordingUrl: string;

  @OneToMany(() => UserEvent, (userEvent) => userEvent.event)
  userEvents: UserEvent[];

  @OneToOne(() => Session, { nullable: true })
  @JoinColumn({ name: 'session_id' })
  session: Session;

  @Column({ name: 'session_id', nullable: true })
  sessionId: string;

  @Column({
    type: 'enum',
    enum: EventType,
    default: EventType.STANDALONE,
  })
  type: EventType;

  @Column({ type: 'text', name: 'cover_url', nullable: true })
  coverUrl: string | null;

  @Column({
    type: 'enum',
    enum: EventCategory,
    name: 'category',
    nullable: true,
  })
  category: EventCategory | null;

  // Тематический рубрикатор (Кино/Музыка/.../Здоровье/Новые увлечения) — не
  // путать с category выше (это формат контента: Трансляция/Лекция/...).
  @Column({ type: 'varchar', length: 255, name: 'topic', nullable: true })
  topic: string | null;

  @Column({ type: 'text', name: 'admin_moderation_comment', nullable: true })
  adminModerationComment: string | null;

  @Column({ type: 'timestamptz', name: 'approved_at', nullable: true })
  approvedAt: Date | null;

  @Column({ type: 'varchar', length: 16, name: 'review_state', nullable: true })
  reviewState: 'pending' | 'approved' | 'rejected' | null;

  @Column({ type: 'boolean', name: 'is_blocked', default: false })
  isBlocked: boolean;

  /** Хэштеги события (без "#") — показываются на сайте рядом с названием. */
  @Column({ type: 'text', array: true, name: 'tags', default: '{}' })
  tags: string[];

  @Column({ type: 'varchar', name: 'slug', unique: true })
  slug: string;

  @Column({ type: 'varchar', name: 'meta_title', nullable: true })
  metaTitle: string | null;

  @Column({ type: 'text', name: 'meta_description', nullable: true })
  metaDescription: string | null;

  @Column({ type: 'text', name: 'og_image', nullable: true })
  ogImage: string | null;

  @Column({ type: 'varchar', name: 'og_title', nullable: true })
  ogTitle: string | null;

  @Column({ type: 'text', name: 'og_description', nullable: true })
  ogDescription: string | null;

  @Column({ type: 'text', name: 'canonical_url', nullable: true })
  canonicalUrl: string | null;

  @Column({ type: 'text', name: 'excerpt', nullable: true })
  excerpt: string | null;

  @Column({ type: 'text', name: 'cover_alt', nullable: true })
  coverAlt: string | null;

  @Column({ type: 'text', array: true, name: 'slug_aliases', default: '{}' })
  slugAliases: string[];

  @Column({ type: 'boolean', default: false })
  noindex: boolean;

  @Column({ type: 'boolean', default: false })
  nofollow: boolean;

  @Column({ type: 'timestamptz', name: 'published_at', default: () => 'CURRENT_TIMESTAMP' })
  publishedAt: Date;

  @CreateDateColumn({ name: 'created_at' })
  createdAt: Date;

  @UpdateDateColumn({ name: 'updated_at' })
  updatedAt: Date;

  registeredCount?: number;
}
