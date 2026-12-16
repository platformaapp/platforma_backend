import { ConfigService } from '@nestjs/config';
import { ServiceUnavailableException } from '@nestjs/common';
import { EmailService } from './email.service';

describe('EmailService mail (mocked provider)', () => {
  let fetchMock: jest.SpyInstance;
  const service = (key = 'unit-test-key') => new EmailService({ get: () => key } as unknown as ConfigService);

  beforeEach(() => {
    fetchMock = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ status: 'success', job_id: 'test-job' }));
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => jest.restoreAllMocks());

  it('keeps moderation details private and escapes user input', async () => {
    await service().sendAccountNotice('mentor@example.test', 'Решение', '<test> & текст');
    const message = JSON.parse(fetchMock.mock.calls[0][1].body).message;
    expect(message.recipients).toEqual([{ email: 'mentor@example.test' }]);
    expect(message.body.html).toContain('&lt;test&gt; &amp; текст');
    expect(message.body.html).toContain('Команда p(34)');
  });

  it('logs provider errors without failing the completed action or leaking addresses', async () => {
    const log = jest.spyOn(console, 'error').mockImplementation(() => {});
    fetchMock.mockResolvedValueOnce(Response.json({ status: 'error', message: 'private@example.test' }));
    await expect(service().sendAccountNotice('private@example.test', 'Решение', 'OK')).resolves.toBeUndefined();
    expect(log).toHaveBeenCalled();
    expect(JSON.stringify(log.mock.calls)).not.toContain('private@example.test');
  });

  const booking = {
    tutor: { email: 'tutor@example.test', fullName: 'Иван & Ко' },
    student: { email: 'student@example.test', fullName: '<Анна>' },
    startTime: new Date(2030, 5, 15, 14, 30),
    price: 1250,
  };

  it('sends private confirmations to both participants and two admins', async () => {
    const failed = await admins('first@example.test,second@example.test').sendSessionBookingEmails(booking);
    expect(failed).toEqual([]);
    const messages = fetchMock.mock.calls.map(([, options]) => JSON.parse(options.body).message);
    expect(messages.map(m => m.recipients)).toEqual([
      [{ email: booking.tutor.email }], [{ email: booking.student.email }],
      [{ email: 'first@example.test' }], [{ email: 'second@example.test' }],
    ]);
    for (const { body } of messages) {
      expect(body.html).toContain('&lt;Анна&gt;');
      expect(body.html).toContain('Иван &amp; Ко');
      expect(body.html).toContain('15.06.2030 в 14:30');
      expect(body.html).toMatch(/1\s?250 ₽/);
      expect(body.html).toContain('оплачено');
    }
  });

  it('deduplicates admin participants and distinguishes free sessions', async () => {
    await admins('TUTOR@example.test;admin@example.test').sendSessionBookingEmails({ ...booking, price: 0 });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    for (const [, options] of fetchMock.mock.calls) {
      expect(JSON.parse(options.body).message.body.html).toContain('оплата не требуется');
    }
  });

  it('isolates rejected mailboxes and still sends without an admin address', async () => {
    fetchMock.mockRejectedValueOnce(new Error('offline'));
    const failed = await admins('').sendSessionBookingEmails(booking);
    expect(failed).toEqual(['tutor', 'ADMIN_NOTIFICATION_EMAIL missing']);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('rejects missing credentials without contacting the provider', async () => {
    const email = service('  ');
    await expect(email.sendPasswordResetEmail('test@example.test', 'test.token.signature', 'Имя')).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('sends a reset link with an escaped name and a bounded HTTPS request', async () => {
    await service().sendPasswordResetEmail('test@example.test', 'test.token.signature', '<b>Имя</b>');
    const [url, options] = fetchMock.mock.calls[0];
    expect(url).toBe('https://goapi.unisender.ru/ru/transactional/api/v1/email/send.json');
    expect(options.signal).toBeInstanceOf(AbortSignal);
    const body = JSON.parse(options.body);
    expect(body.message.recipients).toEqual([{ email: 'test@example.test' }]);
    expect(body.message.body.html).toContain('/reset-password?token=test.token.signature');
    expect(body.message.body.html).toContain('&lt;b&gt;Имя&lt;/b&gt;');
    expect(body.message.body.html).not.toContain('<b>Имя</b>');
  });

  it('sends a password-changed notification without a password or reset token', async () => {
    await service().sendPasswordChangedEmail('test@example.test', 'Имя');
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.message.subject).toBe('Пароль изменён');
    expect(body.message.body.html).toContain('/forgot-password');
    expect(body.message.body.html).not.toContain('token=');
  });

  it('sends an escaped application to the configured admin dashboard', async () => {
    const email = new EmailService({
      get: (name: string) => ({
        ADMIN_NOTIFICATION_EMAIL: ' admin@example.test ', UNISENDER_API_KEY: 'test',
      })[name],
    } as unknown as ConfigService);
    await email.sendTutorApplicationNotification({ fullName: '<Имя>', email: 'tutor@example.test' });
    const { message } = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(message.recipients).toEqual([{ email: 'admin@example.test' }]);
    expect(message.body.html).toContain('https://platformaapp.ru/admin/dashboard');
    expect(message.body.html).toContain('&lt;Имя&gt;');
  });

  const applicant = { fullName: 'Имя', email: 'tutor@example.test' };
  const admins = (addresses: string) => new EmailService({
    get: (name: string) => name === 'ADMIN_NOTIFICATION_EMAIL' ? addresses : name === 'UNISENDER_API_KEY' ? 'test' : undefined,
  } as unknown as ConfigService);

  it('sends one batch with distinct admin recipients, ignoring empty entries', async () => {
    await admins('first@example.test,second@example.test; FIRST@example.test,  ')
      .sendTutorApplicationNotification(applicant);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).message.recipients).toEqual([
      { email: 'first@example.test' }, { email: 'second@example.test' },
    ]);
  });

  it('does not retry the whole batch when only one admin was rejected', async () => {
    fetchMock.mockResolvedValue(Response.json({
      status: 'success', failed_emails: { 'first@example.test': 'invalid' },
    }));
    await admins('first@example.test, second@example.test').sendTutorApplicationNotification(applicant);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('rejected 1 of 2'));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('propagates a rejected batch to the retry worker', async () => {
    fetchMock.mockResolvedValue(Response.json({ status: 'error', code: 204 }, { status: 400 }));
    await expect(admins('a@example.test,b@example.test').sendTutorApplicationNotification(applicant))
      .rejects.toThrow('HTTP 400');
  });

  it('never splits an individual user address into multiple recipients', async () => {
    await service().sendPasswordChangedEmail('a@example.test,b@example.test', 'Имя');
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).message.recipients).toHaveLength(1);
  });

  it('reports a missing admin address instead of silently skipping the application', async () => {
    await expect(service(' ').sendTutorApplicationNotification({
      fullName: 'Имя', email: 'tutor@example.test',
    })).rejects.toThrow('ADMIN_NOTIFICATION_EMAIL');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    { status: 'error', message: 'sender is not verified' },
    { status: 'success', failed_emails: { 'test@example.test': 'rejected' } },
  ])('does not treat provider rejection as delivery success: %j', async result => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify(result)));
    await expect(service().sendPasswordResetEmail('test@example.test', 'test.token.signature', 'Имя')).rejects.toThrow('Unisender Go');
  });
});
