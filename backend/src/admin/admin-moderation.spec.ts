import { BadRequestException } from '@nestjs/common';
import { AdminService } from './admin.service';

describe('Admin tutor moderation', () => {
  const user = {
    id: 'user-id',
    roles: ['student'],
    phone: '+79001112233',
    telegram: 'mentor',
    shortBio: 'Короткое био',
    specialization: 'Кино',
    bio: 'Описание',
    groupMeetings: 'Пока не провожу',
    hourlyRate: 0,
    avatarUrl: '/avatar.jpg',
  };

  function setup(profile = { ...user }, pending = true) {
    const application = { id: 'application-id', status: 'pending', user: profile };
    const users = { findOne: jest.fn().mockResolvedValue(profile), save: jest.fn() };
    const applications = {
      findOne: jest.fn().mockResolvedValue(pending ? application : null),
      save: jest.fn(),
    };
    const service = new AdminService(
      users as never, applications as never, {} as never, {} as never,
      {} as never, {} as never, {} as never,
    );
    return { service, users, applications, profile };
  }

  it('allows a personal commission on a pending application before the tutor role is assigned', async () => {
    const { service, users, profile } = setup();
    await service.setTutorCommission(profile.id, 12.5);
    expect(users.save).toHaveBeenCalledWith(expect.objectContaining({ commissionRate: 12.5 }));
  });

  it('rejects a commission for a user without a tutor role or pending application', async () => {
    const { service, users, profile } = setup({ ...user }, false);
    await expect(service.setTutorCommission(profile.id, 12.5)).rejects.toBeInstanceOf(BadRequestException);
    expect(users.save).not.toHaveBeenCalled();
  });

  it('keeps an incomplete application pending', async () => {
    const { service, applications } = setup({ ...user, specialization: '' });
    await expect(service.approveApplication('application-id')).rejects.toThrow('специализация');
    expect(applications.save).not.toHaveBeenCalled();
  });

  it('approves a complete application with an explicitly entered zero hourly rate', async () => {
    const { service, applications, users } = setup();
    await service.approveApplication('application-id');
    expect(applications.save).toHaveBeenCalledWith(expect.objectContaining({ status: 'approved' }));
    expect(users.save).toHaveBeenCalledWith(expect.objectContaining({ roles: ['student', 'tutor'] }));
  });
});
