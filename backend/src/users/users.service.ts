import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { User } from './user.entity';
import { Repository } from 'typeorm';
import { Slot, SlotStatus } from '../slots/entities/slot.entity';

type UpcomingSlot = { date: string; time: string };

@Injectable()
export class UsersService {
  constructor(
    @InjectRepository(User)
    private usersRepository: Repository<User>
  ) {}

  async findAll(): Promise<Partial<User>[]> {
    return await this.usersRepository.find({
      select: [
        'id',
        'email',
        'fullName',
        'roles',
        'phone',
        'telegram',
        'avatarUrl',
        'bio',
        'shortBio',
        'specialization',
        'createdAt',
        'updatedAt',
      ],
      order: { createdAt: 'DESC' },
    });
  }

  async findTutors(): Promise<(Partial<User> & { nextAvailableSlot: UpcomingSlot | null })[]> {
    const { entities, raw } = await this.usersRepository
      .createQueryBuilder('user')
      .innerJoin(
        'tutor_applications',
        'app',
        `app.id = (SELECT latest.id FROM tutor_applications latest
          WHERE latest.user_id = user.id ORDER BY latest.created_at DESC, latest.id DESC LIMIT 1)
          AND app.status = :status`,
        { status: 'approved' },
      )
      .select([
        'user.id',
        'user.fullName',
        'user.mentorSlug',
        'user.avatarUrl',
        'user.bio',
        'user.shortBio',
        'user.socialUrl',
        'user.telegram',
        'user.roles',
        'user.hourlyRate',
        'user.specialization',
        'user.tags',
      ])
      .addSelect(query => query
        .select("json_build_object('date', slot.date, 'time', left(slot.time::text, 5))")
        .from(Slot, 'slot')
        .where('slot.tutor_id = user.id')
        .andWhere('slot.status = :free', { free: SlotStatus.FREE })
        .andWhere("slot.date + slot.time > (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')")
        .orderBy('slot.date', 'ASC')
        .addOrderBy('slot.time', 'ASC')
        .limit(1), 'next_available_slot')
      .where('user.isBlocked = :isBlocked', { isBlocked: false })
      .andWhere('user.deletedAt IS NULL')
      .orderBy('user.createdAt', 'DESC')
      .getRawAndEntities<{ user_id: string; next_available_slot: UpcomingSlot | null }>();

    const nextSlots = new Map(raw.map(row => [row.user_id, row.next_available_slot]));
    return entities.map(user => ({ ...user, nextAvailableSlot: nextSlots.get(user.id) ?? null }));
  }
}
