import { commissionAmounts, effectiveCommissionRate } from './commission';
import { slotStart } from '../slots/slot-time';
import { ConfigService } from '@nestjs/config';
import { PaymentStatus } from './entities/payment.entity';
import { TransactionStatus } from './entities/transaction.entity';
import { PaymentsService } from './payments.service';
import { YookassaService } from './yookassa.service';

describe('Consultation checkout', () => {
  afterEach(() => jest.restoreAllMocks());

  function setup() {
    const config = new ConfigService({
      FRONTEND_URL: 'https://platformaapp.test',
      YOOKASSA_SHOP_ID: 'test',
      YOOKASSA_SECRET_KEY: 'test',
    });
    const payment = { id: 'payment', sessionId: 'session' };
    const paymentRepository = {
      findOne: jest.fn().mockResolvedValue(null),
      find: jest.fn().mockResolvedValue([]),
      create: jest.fn().mockReturnValue(payment),
      save: jest.fn().mockResolvedValue(payment),
      update: jest.fn().mockResolvedValue({ affected: 1 }),
    };
    const userRepository = { findOne: jest.fn().mockResolvedValue({ defaultPaymentMethodId: 'saved-card' }) };
    const paymentMethodRepository = { findOne: jest.fn().mockResolvedValue({ id: 'saved-card', cardToken: 'test-token' }) };
    const releaseUnpaidSession = jest.fn();
    const confirmPaidSession = jest.fn();
    const updateTransactionStatus = jest.fn();
    const service: PaymentsService = Object.assign(Object.create(PaymentsService.prototype), {
      configService: config,
      logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
      sessionService: { releaseUnpaidSession, confirmPaidSession },
      paymentRepository,
      userRepository,
      paymentMethodRepository,
      sessionRepository: {
        findOne: jest.fn().mockResolvedValue({
          id: 'session', studentId: 'visitor', tutorId: 'host', price: 10, status: 'planned',
          student: { email: 'visitor@example.test' }, tutor: { fullName: 'Наставник' },
        }),
      },
      yookassaService: new YookassaService(config),
      transactionsService: {
        createSessionPaymentTransaction: jest.fn().mockResolvedValue({ id: 'transaction' }),
        updateTransactionYookassaId: jest.fn(),
        updateTransactionStatus,
      },
    });
    return { service, paymentRepository, userRepository, releaseUnpaidSession, confirmPaidSession, updateTransactionStatus };
  }

  it('sends the visitor to checkout even when the account has a default card', async () => {
    const { service, userRepository, releaseUnpaidSession, confirmPaidSession } = setup();
    const fetchPayment = jest.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({
      id: 'provider-payment', status: 'pending', confirmation: { confirmation_url: 'https://checkout.test' },
    }));
    const result = await service.createSessionPayment('visitor', 'session', null);
    expect(result).toMatchObject({ status: PaymentStatus.PROCESSING, redirectUrl: 'https://checkout.test' });
    const payload = JSON.parse(String(fetchPayment.mock.calls[0][1].body));
    expect(payload.confirmation).toEqual({ type: 'redirect', return_url: 'https://platformaapp.test/myevents?sessionPayment=payment' });
    expect(payload).not.toHaveProperty('payment_method_id');
    expect(userRepository.findOne).not.toHaveBeenCalled();
    expect(releaseUnpaidSession).not.toHaveBeenCalled();
    expect(confirmPaidSession).not.toHaveBeenCalled();
  });

  it('keeps the reason from a declined saved-card payment and releases the slot', async () => {
    const { service, paymentRepository, releaseUnpaidSession, confirmPaidSession, updateTransactionStatus } = setup();
    const fetchPayment = jest.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({
      id: 'provider-payment', status: 'canceled', cancellation_details: { reason: 'insufficient_funds' },
    }));
    const result = await service.createSessionPayment('visitor', 'session', 'saved-card');
    const payload = JSON.parse(String(fetchPayment.mock.calls[0][1].body));
    expect(payload.payment_method_id).toBe('test-token');
    expect(payload).not.toHaveProperty('confirmation');
    expect(result.status).toBe(PaymentStatus.FAILED);
    expect(result.errorMessage).toContain('недостаточно средств');
    expect(paymentRepository.update).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'payment' }),
      { status: PaymentStatus.FAILED, errorMessage: result.errorMessage });
    expect(updateTransactionStatus).toHaveBeenCalledWith('provider-payment', TransactionStatus.FAILED, 'insufficient_funds');
    expect(releaseUnpaidSession).toHaveBeenCalledWith('session');
    expect(confirmPaidSession).not.toHaveBeenCalled();
  });
  it('releases an unpaid slot only after YooKassa confirms cancellation', async () => {
    const { service, paymentRepository, releaseUnpaidSession } = setup();
    paymentRepository.find.mockResolvedValue([{ id: 'payment', sessionId: 'session', providerPaymentId: 'provider-payment' }]);
    jest.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ id: 'provider-payment', status: 'pending' }))
      .mockResolvedValueOnce(Response.json({ id: 'provider-payment', status: 'canceled' }));
    await service.reconcileUnpaidConsultations();
    expect(releaseUnpaidSession).not.toHaveBeenCalled();
    await service.reconcileUnpaidConsultations();
    expect(releaseUnpaidSession).toHaveBeenCalledWith('session');
  });

  it('charges a 20% default from the first kopeck and preserves individual rates', async () => {
    const manager = { findOneBy: jest.fn().mockResolvedValue(null) } as any;
    expect(await effectiveCommissionRate(manager, null)).toBe(20);
    expect(commissionAmounts(5, 20)).toEqual({ platformFee: 1, mentorRevenue: 4 });
    expect(commissionAmounts(10.03, 20)).toEqual({ platformFee: 2.01, mentorRevenue: 8.02 });
    expect(commissionAmounts(0, 20)).toEqual({ platformFee: 0, mentorRevenue: 0 });
    manager.findOneBy.mockResolvedValue({ value: '18' });
    expect(await effectiveCommissionRate(manager, null)).toBe(18);
    expect(await effectiveCommissionRate(manager, 0)).toBe(0);
    expect(await effectiveCommissionRate(manager, 12.5)).toBe(12.5);
  });

  it('reads slot times in UTC with or without seconds', () => {
    expect(slotStart('2035-06-12', '03:00').toISOString()).toBe('2035-06-12T03:00:00.000Z');
    expect(slotStart('2035-06-12', '03:00:00').toISOString()).toBe('2035-06-12T03:00:00.000Z');
  });

});
