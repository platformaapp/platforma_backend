import { Logger } from '@nestjs/common';
import { Repository } from 'typeorm';
import { TutorApplication } from '../admin/entities/tutor-application.entity';
import { EmailService } from '../notifications/email.service';
import { TutorApplicationMailService } from './tutor-application-mail.service';

describe('Tutor application mail', () => {
  const update = jest.fn();
  const user = { email: 'applicant@example.test' };
  const send = jest.fn();
  const service = new TutorApplicationMailService(
    {
      find: async () => [{ id: 'one', notificationAttempts: 0, user }],
      update,
    } as unknown as Repository<TutorApplication>,
    { sendTutorApplicationNotification: send } as unknown as EmailService
  );

  beforeEach(() => {
    jest.resetAllMocks();
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
  });
  afterEach(() => jest.restoreAllMocks());

  it('skips an application claimed by another worker', async () => {
    update.mockResolvedValue({ affected: 0 });
    await service.deliverDue();
    expect(send).not.toHaveBeenCalled();
  });

  it('keeps the retry scheduled when the provider rejects the message', async () => {
    update.mockResolvedValue({ affected: 1 });
    send.mockRejectedValue(new Error('rejected'));
    await service.deliverDue();
    expect(update).toHaveBeenCalledTimes(1);
    expect(update.mock.calls[0][1].notificationDueAt.getTime()).toBeGreaterThan(Date.now());
    expect(send).toHaveBeenCalledWith(user);
  });

  it('clears the next attempt only after provider acceptance', async () => {
    update.mockResolvedValue({ affected: 1 });
    await service.deliverDue();
    expect(update).toHaveBeenLastCalledWith('one', {
      notificationAcceptedAt: expect.any(Date), notificationDueAt: null,
    });
  });
});
