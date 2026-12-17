import { commissionAmounts, effectiveCommissionRate } from './commission';
import { Cron } from '@nestjs/schedule';
import { SessionService } from '../session/session.service';
import {
  Injectable,
  Logger,
  NotFoundException,
  BadRequestException,
  InternalServerErrorException,
  HttpException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, LessThan, Not, Repository } from 'typeorm';
import { Payment, PaymentStatus } from './entities/payment.entity';
import { Session, SessionStatus } from '../session/entities/session.entity';
import { PaymentMethod, PaymentMethodStatus } from './entities/payment-method.entity';
import { User } from '../users/user.entity';
import { YookassaRejectedRequest, YookassaService } from './yookassa.service';
import { YookassaWebhookDto } from './dto/yookassa-webhook.dto';
import { ConfigService } from '@nestjs/config';
import { TransactionsService } from './transactions.service';
import { TransactionStatus, TransactionType } from './entities/transaction.entity';
import { UserEvent, ParticipationStatus, PaymentStatus as UserEventPaymentStatus } from 'src/events/entities/user-event.entity';
import { Event } from 'src/events/entities/event.entity';
import { TutorPayout, PayoutStatus } from 'src/payouts/entities/tutor-payout.entity';
import type { YookassaPayment } from '../utils/types';

function sessionPaymentFailureMessage(reason?: string): string {
  switch (reason) {
    case 'insufficient_funds':
      return 'На карте недостаточно средств. Попробуйте оплатить другой картой.';
    case 'expired_on_confirmation':
      return 'Время на подтверждение оплаты истекло. Выберите время встречи и начните оплату заново.';
    case '3d_secure_failed':
      return 'Банк не подтвердил оплату. Повторите подтверждение или выберите другую карту.';
    case 'card_expired':
      return 'Срок действия карты истёк. Попробуйте оплатить другой картой.';
    case 'permission_revoked':
    case 'payment_method_restricted':
      return 'Этим способом оплатить не удалось. Выберите другой способ оплаты.';
    case 'canceled_by_merchant':
      return 'Платёж отменён. Если ошибка повторится, обратитесь в поддержку.';
    default:
      return 'Оплата не прошла. Выберите время встречи и попробуйте другой способ оплаты.';
  }
}

/** Строка истории платежей в профиле (сессии + мероприятия). */
export type StudentPaymentHistoryItem = {
  id: string;
  kind: 'session' | 'event';
  amount: number;
  currency: string;
  status: PaymentStatus;
  createdAt: Date;
  paidAt: Date | null;
  sessionId: string | null;
  eventId: string | null;
  eventTitle: string | null;
  counterpartyName: string | null;
  errorMessage: string | null;
};

@Injectable()
export class PaymentsService {
  private readonly logger = new Logger(PaymentsService.name);

  constructor(
    private readonly sessionService: SessionService,
    @InjectRepository(Payment)
    private paymentRepository: Repository<Payment>,
    @InjectRepository(Session)
    private sessionRepository: Repository<Session>,
    @InjectRepository(PaymentMethod)
    private paymentMethodRepository: Repository<PaymentMethod>,
    @InjectRepository(User)
    private userRepository: Repository<User>,
    private yookassaService: YookassaService,
    private transactionsService: TransactionsService,
    private configService: ConfigService,
    @InjectRepository(UserEvent)
    private userEventRepository: Repository<UserEvent>,
    @InjectRepository(Event)
    private eventRepository: Repository<Event>,
    @InjectRepository(TutorPayout)
    private tutorPayoutRepository: Repository<TutorPayout>
  ) {}

  async createSessionPayment(
    userId: string,
    sessionId: string,
    paymentMethodId?: string | null
  ): Promise<{
    paymentId: string;
    yookassaPaymentId?: string;
    status: PaymentStatus;
    redirectUrl?: string;
    errorMessage?: string;
    amount: number;
    currency: string;
    transactionId: string;
  }> {
    const session = await this.sessionRepository.findOne({
      where: { id: sessionId },
      relations: ['tutor', 'student'],
    });

    if (!session) {
      throw new NotFoundException('Session not found');
    }

    if (session.studentId !== userId) {
      throw new BadRequestException('You can only pay for your own sessions');
    }

    const existingPayment = await this.paymentRepository.findOne({
      where: { sessionId, status: In([PaymentStatus.SUCCESS, PaymentStatus.PAID, PaymentStatus.PENDING, PaymentStatus.PROCESSING]) },
    });

    if (existingPayment) {
      throw new BadRequestException('Оплата уже начата или завершена');
    }

    if (session.status !== SessionStatus.PLANNED) {
      throw new BadRequestException('Cannot pay for this session status');
    }

    // null explicitly requests YooKassa checkout without charging a saved card.
    let paymentMethod: PaymentMethod | null = null;
    if (paymentMethodId) {
      paymentMethod = await this.paymentMethodRepository.findOne({
        where: { id: paymentMethodId, userId, status: PaymentMethodStatus.ACTIVE },
      });
      if (!paymentMethod) throw new NotFoundException('Payment method not found or not active');
    } else if (paymentMethodId === undefined) {
      const user = await this.userRepository.findOne({ where: { id: userId } });
      if (user?.defaultPaymentMethodId) {
        paymentMethod = await this.paymentMethodRepository.findOne({
          where: { id: user.defaultPaymentMethodId, userId, status: PaymentMethodStatus.ACTIVE },
        });
      }
    }

    const returnUrl = new URL('/myevents', this.configService.get<string>('FRONTEND_URL'));
    const transaction = await this.transactionsService.createSessionPaymentTransaction(
      userId,
      paymentMethod?.id ?? null,
      session.price,
      `Оплата сессии с репетитором ${session.tutor.fullName}`
    );

    const payment = this.paymentRepository.create({
      user: { id: userId },
      userId,
      tutor: session.tutor,
      tutorId: session.tutorId,
      session: { id: sessionId },
      sessionId,
      transaction: { id: transaction.id },
      transactionId: transaction.id,
      amount: session.price,
      currency: 'RUB',
      status: PaymentStatus.PENDING,
    });

    const savedPayment = await this.paymentRepository.save(payment);
    this.logger.log(`Payment record created: ${savedPayment.id}, transaction: ${transaction.id}`);

    returnUrl.searchParams.set('sessionPayment', savedPayment.id);
    try {
      const yookassaPayment = await this.yookassaService.createSessionPayment({
        amount: session.price,
        paymentMethodToken: paymentMethod?.cardToken,
        description: `Оплата сессии с репетитором ${session.tutor.fullName}`,
        paymentId: savedPayment.id,
        returnUrl: returnUrl.toString(),
        customerEmail: session.student.email,
      });

      savedPayment.providerPaymentId = yookassaPayment.id;
      await this.paymentRepository.update(savedPayment.id, { providerPaymentId: yookassaPayment.id });
      await this.transactionsService.updateTransactionYookassaId(transaction.id, yookassaPayment.id);
      savedPayment.status = await this.applySessionPayment(savedPayment, yookassaPayment);

      return {
        paymentId: savedPayment.id,
        yookassaPaymentId: yookassaPayment.id,
        status: savedPayment.status,
        redirectUrl: yookassaPayment.confirmation_url,
        errorMessage: savedPayment.errorMessage ?? undefined,
        amount: session.price,
        currency: 'RUB',
        transactionId: transaction.id,
      };
    } catch (error) {
      // A timeout or local persistence error does not prove the card was declined.
      if (savedPayment.providerPaymentId || !(error instanceof YookassaRejectedRequest)) {
        this.logger.error(`Unknown payment result for ${savedPayment.id}; awaiting reconciliation`);
        return {
          paymentId: savedPayment.id, status: PaymentStatus.PROCESSING,
          amount: session.price, currency: 'RUB', transactionId: transaction.id,
        };
      }
      await this.paymentRepository.update(savedPayment.id, { status: PaymentStatus.FAILED, errorMessage: 'Платёж отклонён' });
      throw new BadRequestException('Платёж отклонён');
    }
  }

  private async applySessionPayment(
    payment: Payment,
    provider: Pick<YookassaPayment, 'status' | 'cancellation_details'>,
  ): Promise<PaymentStatus> {
    const success = provider.status === 'succeeded';
    const failed = provider.status === 'canceled' || provider.status === 'failed';
    const status = success ? PaymentStatus.SUCCESS : failed ? PaymentStatus.FAILED : PaymentStatus.PROCESSING;
    const reason = provider.cancellation_details?.reason;
    const changes: Partial<Payment> = { status };
    if (success) changes.paidAt = new Date();
    if (failed) changes.errorMessage = sessionPaymentFailureMessage(reason);
    const changed = await this.paymentRepository.update(
      { id: payment.id, status: In([PaymentStatus.PENDING, PaymentStatus.PROCESSING]) },
      changes
    );
    const result = changed.affected ? changes : await this.paymentRepository.findOneByOrFail({ id: payment.id });
    payment.errorMessage = result.errorMessage;
    const current = result.status;
    if (current === PaymentStatus.SUCCESS) {
      await this.sessionService.confirmPaidSession(payment.sessionId, payment.id);
    } else if (current === PaymentStatus.FAILED) {
      await this.sessionService.releaseUnpaidSession(payment.sessionId);
    }
    if (changed.affected) {
      await this.transactionsService.updateTransactionStatus(payment.providerPaymentId,
        success ? TransactionStatus.SUCCEEDED : failed ? TransactionStatus.FAILED : TransactionStatus.PENDING,
        failed ? reason : undefined);
      if (failed) this.logger.warn(`Session payment ${payment.id} cancelled by provider: ${reason || 'unknown'}`);
    }
    return current;
  }

  @Cron('*/2 * * * *', { waitForCompletion: true })
  async reconcileUnpaidConsultations(): Promise<void> {
    const pending = await this.paymentRepository.find({
      where: [
        {
          session: { status: SessionStatus.PLANNED },
          status: In([PaymentStatus.SUCCESS, PaymentStatus.FAILED]),
          updatedAt: LessThan(new Date(Date.now() - 120_000)),
        },
        {
          sessionId: Not(IsNull()), providerPaymentId: Not(IsNull()),
          status: In([PaymentStatus.PENDING, PaymentStatus.PROCESSING]),
          updatedAt: LessThan(new Date(Date.now() - 120_000)),
        },
      ],
      order: { updatedAt: 'ASC' },
      take: 50,
    });
    for (const payment of pending) {
      try {
        if (payment.status === PaymentStatus.FAILED) {
          await this.sessionService.releaseUnpaidSession(payment.sessionId);
          continue;
        }
        if (payment.status === PaymentStatus.SUCCESS) {
          await this.sessionService.confirmPaidSession(payment.sessionId, payment.id);
          continue;
        }
        const remote = await this.yookassaService.getPayment(payment.providerPaymentId);
        await this.applySessionPayment(payment, remote);
      } catch {
        this.logger.warn(`Could not reconcile consultation payment ${payment.id}`);
        // Rotate the retry queue so other consultations are still checked when YooKassa is unavailable.
        await this.paymentRepository.update(
          { id: payment.id, status: payment.status },
          { updatedAt: new Date() },
        );
      }
    }
  }

  async getPaymentStatus(paymentId: string, userId: string): Promise<Payment & { confirmationUrl?: string }> {
    const payment = await this.paymentRepository.findOne({
      where: { id: paymentId, userId },
      relations: ['session', 'tutor', 'transaction'],
    });

    if (!payment) {
      throw new NotFoundException('Payment not found');
    }

    if (payment.sessionId && payment.status === PaymentStatus.SUCCESS && payment.session?.status === SessionStatus.PLANNED) {
      await this.sessionService.confirmPaidSession(payment.sessionId, payment.id);
    }
    if (payment.sessionId && payment.status === PaymentStatus.FAILED && payment.session?.status === SessionStatus.PLANNED) {
      await this.sessionService.releaseUnpaidSession(payment.sessionId);
    }
    if (payment.sessionId && payment.providerPaymentId &&
        [PaymentStatus.PENDING, PaymentStatus.PROCESSING].includes(payment.status)) {
      const remote = await this.yookassaService.getPayment(payment.providerPaymentId);
      payment.status = await this.applySessionPayment(payment, remote);
      if (payment.status === PaymentStatus.PROCESSING) {
        return { ...payment, confirmationUrl: remote.confirmation?.confirmation_url };
      }
    }
    return payment;
  }

  /** История для профиля: оплаты сессий (таблица payments) + оплаченные мероприятия (user_events), т.к. события раньше не создавали запись в payments. */
  async getStudentPayments(
    userId: string,
    page = 1,
    limit = 20
  ): Promise<{
    data: StudentPaymentHistoryItem[];
    total: number;
    page: number;
    limit: number;
  }> {
    const skip = (page - 1) * limit;

    const [sessionPayments, allEvents] = await Promise.all([
      this.paymentRepository.find({
        where: { userId },
        relations: ['session', 'tutor'],
        order: { createdAt: 'DESC' },
      }),
      this.userEventRepository.find({
        where: { userId },
        relations: ['event', 'event.mentor'],
        order: { updatedAt: 'DESC' },
      }),
    ]);

    const sessionItems = sessionPayments.map((p) => ({
      row: {
        id: p.id,
        kind: 'session' as const,
        amount: Number(p.amount),
        currency: p.currency,
        status: p.status,
        createdAt: p.createdAt,
        paidAt: p.paidAt ?? null,
        sessionId: p.sessionId ?? null,
        eventId: null,
        eventTitle: null,
        counterpartyName: p.tutor?.fullName ?? null,
        errorMessage: p.errorMessage ?? null,
      } satisfies StudentPaymentHistoryItem,
      sortAt: p.paidAt ?? p.createdAt,
    }));

    const eventItems = allEvents.map((ue) => {
      const ev = ue.event;
      const isPaid = ue.paymentStatus === UserEventPaymentStatus.PAID;
      return {
        row: {
          id: ue.id,
          kind: 'event' as const,
          amount: ev ? Number(ev.price) : 0,
          currency: 'RUB',
          status: isPaid ? PaymentStatus.SUCCESS : (PaymentStatus.PENDING as PaymentStatus),
          createdAt: ue.createdAt,
          paidAt: isPaid ? ue.updatedAt : null,
          sessionId: null,
          eventId: ue.eventId,
          eventTitle: ev?.title ?? null,
          counterpartyName: ev?.mentor?.fullName ?? null,
          errorMessage: null,
        } satisfies StudentPaymentHistoryItem,
        sortAt: ue.createdAt,
      };
    });

    const merged = [...sessionItems, ...eventItems].sort(
      (a, b) => b.sortAt.getTime() - a.sortAt.getTime()
    );

    const total = merged.length;
    const data = merged.slice(skip, skip + limit).map((m) => m.row);

    return { data, total, page, limit };
  }

  async handlePaymentWebhook(webhookData: YookassaWebhookDto): Promise<void> {
    const { object } = webhookData;

    this.logger.log(`Processing payment webhook: ${object.id}, status: ${object.status}`);

    if (object.metadata?.type === 'session_payment') {
      const remote = await this.yookassaService.getPayment(object.id);
      // A webhook can arrive before the create-payment response, or after a network timeout.
      // Use only metadata fetched directly from the provider for reconciliation.
      let payment = await this.paymentRepository.findOneBy({ providerPaymentId: object.id });
      if (!payment && remote.metadata?.type === 'session_payment' && remote.metadata.payment_id) {
        const pending = await this.paymentRepository.findOneBy({
          id: remote.metadata.payment_id, providerPaymentId: IsNull(), status: PaymentStatus.PENDING,
        });
        if (pending?.sessionId && remote.id === object.id && remote.amount?.currency === pending.currency &&
            Number(remote.amount.value) === Number(pending.amount)) {
          await this.paymentRepository.update({ id: pending.id, providerPaymentId: IsNull() }, { providerPaymentId: remote.id });
          await this.transactionsService.updateTransactionYookassaId(pending.transactionId, remote.id);
          payment = await this.paymentRepository.findOneBy({ providerPaymentId: remote.id });
        }
      }
      if (!payment?.sessionId) throw new NotFoundException('Session payment not found');
      await this.applySessionPayment(payment, remote);
      return;
    }

    await this.transactionsService.handleYookassaWebhook(webhookData);

    const payment = await this.paymentRepository.findOne({
      where: { providerPaymentId: object.id },
      relations: ['session'],
    });

    if (!payment) {
      // Платёж мероприятия не создаёт запись в таблице payments.
      // Идентификатор user_event передаётся в metadata.payment_id.
      const metadataPaymentId = (object.metadata as Record<string, string> | undefined)
        ?.payment_id;
      if (metadataPaymentId) {
        if (object.status === 'succeeded') {
          await this.userEventRepository.update(metadataPaymentId, {
            paymentStatus: UserEventPaymentStatus.PAID,
            status: ParticipationStatus.REGISTERED,
          });
          this.logger.log(`UserEvent ${metadataPaymentId} marked as PAID via webhook`);
        } else if (object.status === 'canceled' || object.status === 'failed') {
          await this.userEventRepository.update(metadataPaymentId, {
            paymentStatus: UserEventPaymentStatus.FAILED,
          });
          this.logger.log(`UserEvent ${metadataPaymentId} marked as FAILED via webhook (status: ${object.status})`);
        } else {
          this.logger.log(
            `Event payment webhook with status ${object.status} for userEvent ${metadataPaymentId}, no action`
          );
        }
        return;
      }
      this.logger.error(`Payment not found for providerPaymentId: ${object.id}`);
      throw new NotFoundException('Payment not found');
    }

    if (payment.sessionId) {
      const remote = await this.yookassaService.getPayment(object.id);
      await this.applySessionPayment(payment, remote);
    }
  }

  async handlePaymentCallback(paymentId: string): Promise<{
    status: 'succeeded' | 'pending' | 'failed';
    message: string;
    paymentId: string;
    redirectUrl: string;
  }> {
    this.logger.log(`Handling payment callback for: ${paymentId}`);

    try {
      const yookassaPayment = await this.yookassaService.getPayment(paymentId);

      const transaction = await this.transactionsService.getTransactionByYookassaId(paymentId);

      if (!transaction) {
        // Event payments do not create a Transaction record.
        // Check if this yookassaPaymentId belongs to a UserEvent and sync its status.
        const userEvent = await this.userEventRepository.findOne({
          where: { yookassaPaymentId: paymentId },
        });

        if (userEvent) {
          const frontendUrl = this.configService.get<string>('FRONTEND_URL');
          if (yookassaPayment.status === 'succeeded') {
            await this.userEventRepository.update(userEvent.id, {
              paymentStatus: UserEventPaymentStatus.PAID,
              status: ParticipationStatus.REGISTERED,
            });
            this.logger.log(`UserEvent ${userEvent.id} marked as PAID via callback`);
            return {
              status: 'succeeded' as const,
              message: 'Оплата мероприятия прошла успешно',
              paymentId,
              redirectUrl: `${frontendUrl}/events/${userEvent.eventId}?payment=success`,
            };
          } else if (yookassaPayment.status === 'canceled' || yookassaPayment.status === 'failed') {
            await this.userEventRepository.update(userEvent.id, {
              paymentStatus: UserEventPaymentStatus.FAILED,
            });
            throw new BadRequestException(
              yookassaPayment.cancellation_details?.reason || 'Платеж отменен'
            );
          }
          return {
            status: 'pending' as const,
            message: 'Платеж обрабатывается',
            paymentId,
            redirectUrl: `${frontendUrl}/events/${userEvent.eventId}?payment=callback`,
          };
        }

        throw new NotFoundException(`Transaction not found for payment: ${paymentId}`);
      }

      if (transaction.type === TransactionType.SESSION_PAYMENT) {
        const payment = await this.paymentRepository.findOneByOrFail({ transactionId: transaction.id });
        const status = await this.applySessionPayment(payment, yookassaPayment);
        return {
          status: status === PaymentStatus.SUCCESS ? 'succeeded' : status === PaymentStatus.FAILED ? 'failed' : 'pending',
          message: status === PaymentStatus.SUCCESS ? 'Оплата прошла' : status === PaymentStatus.FAILED ? payment.errorMessage || 'Оплата отклонена' : 'Платёж обрабатывается',
          paymentId: payment.id,
          redirectUrl: `${this.configService.get<string>('FRONTEND_URL')}/myevents?sessionPayment=${payment.id}`,
        };
      }

      switch (yookassaPayment.status) {
        case 'succeeded': {
          await this.transactionsService.updateTransactionStatus(
            paymentId,
            TransactionStatus.SUCCEEDED
          );

          if (transaction.type === TransactionType.CARD_BINDING) {
            const paymentMethod = await this.paymentMethodRepository.findOne({
              where: {
                bindTransactionId: transaction.id,
                status: PaymentMethodStatus.PENDING,
              },
            });

            if (paymentMethod && yookassaPayment.payment_method?.id) {
              paymentMethod.cardToken = yookassaPayment.payment_method.id;
              paymentMethod.status = PaymentMethodStatus.ACTIVE;

              if (yookassaPayment.payment_method.card) {
                const card = yookassaPayment.payment_method.card;
                paymentMethod.cardMasked = `${card.first6}******${card.last4}`;
                paymentMethod.cardType = card.card_type;
                paymentMethod.expiryMonth = card.expiry_month;
                paymentMethod.expiryYear = card.expiry_year;
              }

              await this.paymentMethodRepository.save(paymentMethod);

              const userCards = await this.paymentMethodRepository.count({
                where: {
                  userId: transaction.userId,
                  status: PaymentMethodStatus.ACTIVE,
                },
              });

              if (userCards === 1) {
                await this.userRepository.update(transaction.userId, {
                  defaultPaymentMethodId: paymentMethod.id,
                });
              }

              this.logger.log(`Payment method ${paymentMethod.id} activated via callback`);
            }
          }

          const redirectUrl = `${this.configService.get<string>('FRONTEND_URL')}/payment-methods?status=success`;
          return {
            status: 'succeeded' as const,
            message:
              transaction.type === TransactionType.CARD_BINDING
                ? 'Карта успешно привязана'
                : 'Платеж успешно завершен',
            paymentId: transaction.id,
            redirectUrl: redirectUrl,
          };
        }

        case 'canceled':
        case 'failed':
          await this.transactionsService.updateTransactionStatus(
            paymentId,
            TransactionStatus.FAILED,
            yookassaPayment.cancellation_details?.reason || 'Payment failed'
          );

          if (transaction.type === TransactionType.CARD_BINDING) {
            await this.paymentMethodRepository.update(
              { bindTransactionId: transaction.id },
              { status: PaymentMethodStatus.DELETED }
            );
          }

          throw new BadRequestException(
            yookassaPayment.cancellation_details?.reason || 'Платеж отменен'
          );

        case 'waiting_for_capture': {
          await this.yookassaService.capturePayment(paymentId);

          await this.transactionsService.updateTransactionStatus(
            paymentId,
            TransactionStatus.SUCCEEDED
          );

          let captureRedirectUrl: string;

          if (transaction.type === TransactionType.CARD_BINDING) {
            const paymentMethod = await this.paymentMethodRepository.findOne({
              where: {
                bindTransactionId: transaction.id,
                status: PaymentMethodStatus.PENDING,
              },
            });

            if (paymentMethod && yookassaPayment.payment_method?.id) {
              paymentMethod.cardToken = yookassaPayment.payment_method.id;
              paymentMethod.status = PaymentMethodStatus.ACTIVE;

              if (yookassaPayment.payment_method.card) {
                const card = yookassaPayment.payment_method.card;
                paymentMethod.cardMasked = `${card.first6}******${card.last4}`;
                paymentMethod.cardType = card.card_type;
                paymentMethod.expiryMonth = card.expiry_month;
                paymentMethod.expiryYear = card.expiry_year;
              }

              await this.paymentMethodRepository.save(paymentMethod);

              const userCards = await this.paymentMethodRepository.count({
                where: {
                  userId: transaction.userId,
                  status: PaymentMethodStatus.ACTIVE,
                },
              });

              if (userCards === 1) {
                await this.userRepository.update(transaction.userId, {
                  defaultPaymentMethodId: paymentMethod.id,
                });
              }

              this.logger.log(
                `Payment method ${paymentMethod.id} activated via waiting_for_capture callback`
              );
            }

            captureRedirectUrl = `${this.configService.get<string>('FRONTEND_URL')}/payment-methods?status=success`;
          } else {
            captureRedirectUrl = `${this.configService.get<string>('FRONTEND_URL')}/payments/status?payment_id=${paymentId}`;
          }

          return {
            status: 'succeeded' as const,
            message:
              transaction.type === TransactionType.CARD_BINDING
                ? 'Карта успешно привязана'
                : 'Платеж требует подтверждения',
            paymentId: transaction.id,
            redirectUrl: captureRedirectUrl,
          };
        }

        case 'pending':
          return {
            status: 'pending' as const,
            message: 'Платеж обрабатывается',
            paymentId: transaction.id,
            redirectUrl: `${this.configService.get<string>('FRONTEND_URL')}/payments/status?payment_id=${paymentId}`,
          };

        default:
          this.logger.warn(`Unknown payment status: ${yookassaPayment.status}`);
          throw new BadRequestException('Неизвестный статус платежа');
      }
    } catch (error) {
      if (error instanceof HttpException) {
        throw error;
      }

      const errorMessage =
        error instanceof Error
          ? error.message
          : typeof error === 'string'
            ? error
            : 'Unknown Error';

      this.logger.error(`Error processing payment callback: ${errorMessage}`);

      await this.transactionsService.updateTransactionStatus(
        paymentId,
        TransactionStatus.FAILED,
        errorMessage
      );

      throw new InternalServerErrorException(`Payment processing error: ${errorMessage}`);
    }
  }

  async syncEventPaymentStatus(
    userId: string,
    eventId: string,
    yookassaPaymentIdParam?: string
  ): Promise<{ paymentStatus: string; synced: boolean; confirmationUrl?: string }> {
    const userEvent = await this.userEventRepository.findOne({
      where: { eventId, userId },
    });

    if (!userEvent) {
      throw new NotFoundException('Регистрация на событие не найдена');
    }

    if (userEvent.paymentStatus === UserEventPaymentStatus.PAID) {
      return { paymentStatus: 'paid', synced: false };
    }

    const effectiveYookassaId = userEvent.yookassaPaymentId ?? yookassaPaymentIdParam;

    if (!effectiveYookassaId) {
      return { paymentStatus: userEvent.paymentStatus, synced: false };
    }

    // If we got the ID from the query param but it wasn't stored in DB, persist it now
    if (!userEvent.yookassaPaymentId && yookassaPaymentIdParam) {
      try {
        await this.userEventRepository.update(userEvent.id, { yookassaPaymentId: yookassaPaymentIdParam });
      } catch (dbErr) {
        this.logger.warn(`Could not persist yookassaPaymentId from query param: ${(dbErr as Error).message}`);
      }
    }

    const yookassaPayment = await this.yookassaService.getPayment(effectiveYookassaId);
    this.logger.log(
      `Syncing event payment ${effectiveYookassaId}: YooKassa status = ${yookassaPayment.status}`
    );

    if (yookassaPayment.status === 'succeeded') {
      await this.userEventRepository.update(userEvent.id, {
        paymentStatus: UserEventPaymentStatus.PAID,
        status: ParticipationStatus.REGISTERED,
      });
      return { paymentStatus: 'paid', synced: true };
    }

    if (yookassaPayment.status === 'canceled' || yookassaPayment.status === 'failed') {
      await this.userEventRepository.update(userEvent.id, {
        paymentStatus: UserEventPaymentStatus.FAILED,
      });
      return { paymentStatus: 'failed', synced: true };
    }

    return {
      paymentStatus: yookassaPayment.status,
      synced: false,
      confirmationUrl: yookassaPayment.confirmation?.confirmation_url,
    };
  }

  async createEventPayment(
    userId: string,
    eventId: string,
    paymentMethodId?: string
  ): Promise<{ confirmationUrl?: string; status: string; message: string; yookassaPaymentId?: string }> {
    const event = await this.eventRepository.findOne({
      where: { id: eventId },
      relations: ['mentor'],
    });

    if (!event) throw new NotFoundException('Событие не найдено');
    if (event.price <= 0) throw new BadRequestException('Событие бесплатное, оплата не требуется');

    const userEvent = await this.userEventRepository.findOne({
      where: { eventId, userId },
    });

    if (!userEvent) throw new BadRequestException('Вы не зарегистрированы на это событие');
    if (userEvent.paymentStatus === UserEventPaymentStatus.PAID) {
      throw new BadRequestException('Событие уже оплачено');
    }

    // If there is already a live pending YooKassa payment, return its confirmation URL
    // instead of creating a duplicate charge.
    if (
      userEvent.paymentStatus === UserEventPaymentStatus.PENDING &&
      userEvent.yookassaPaymentId
    ) {
      try {
        const existing = await this.yookassaService.getPayment(userEvent.yookassaPaymentId);
        if (existing.status === 'pending') {
          this.logger.log(
            `Reusing existing pending YooKassa payment ${existing.id} for event ${eventId}`
          );
          return {
            status: existing.status,
            confirmationUrl: existing.confirmation?.confirmation_url,
            message: 'Оплата уже создана, перейдите по ссылке для подтверждения',
            yookassaPaymentId: existing.id,
          };
        }
      } catch (checkErr) {
        this.logger.warn(
          `Could not check existing payment ${userEvent.yookassaPaymentId}: ${(checkErr as Error).message}`
        );
      }
    }

    // Older checkouts keep their previously quoted amount. Snapshot only a new charge.
    if (userEvent.mentorRevenue == null && !userEvent.yookassaPaymentId) {
      const rate = await effectiveCommissionRate(this.userEventRepository.manager, event.mentor.commissionRate);
      await this.userEventRepository.update(
        { id: userEvent.id, mentorRevenue: IsNull(), yookassaPaymentId: IsNull() },
        { mentorRevenue: commissionAmounts(event.price, rate).mentorRevenue },
      );
    }

    const returnUrl = `${this.configService.get<string>('FRONTEND_URL')}/events/${eventId}?payment=callback`;

    let yookassaPayment: { id: string; status: string; confirmation_url?: string };

    // Try to resolve a saved payment method. If none is attached, fall back to
    // a fresh YooKassa redirect payment so the user can enter card details.
    let savedCardToken: string | undefined;
    try {
      const paymentMethod = await this.resolvePaymentMethod(userId, paymentMethodId);
      savedCardToken = paymentMethod.cardToken ?? undefined;
      this.logger.log(
        `Using saved payment method for event ${eventId}: cardToken_prefix=${savedCardToken?.substring(0, 8)}...`
      );
    } catch (resolveError) {
      const msg = resolveError instanceof Error ? resolveError.message : String(resolveError);
      if (
        resolveError instanceof BadRequestException &&
        (msg.includes('Не выбран способ оплаты') || msg.includes('payment method'))
      ) {
        this.logger.log(
          `No saved payment method for user ${userId} — creating redirect payment for event ${eventId}`
        );
        // savedCardToken stays undefined; YooKassa will present its hosted payment form
      } else {
        throw resolveError;
      }
    }

    try {
      this.logger.log(
        `Creating YooKassa payment for event ${eventId}: savedCard=${savedCardToken ? `${savedCardToken.substring(0, 8)}...` : 'none (redirect)'}`
      );
      const eventPayer = await this.userRepository.findOne({ where: { id: userId } });
      yookassaPayment = await this.yookassaService.createSessionPayment({
        amount: Number(event.price),
        paymentMethodToken: savedCardToken,
        description: `Оплата мероприятия: ${event.title}`,
        paymentId: userEvent.id,
        returnUrl,
        metadataType: 'event_payment',
        customerEmail: eventPayer?.email,
      });
      this.logger.log(
        `YooKassa payment created for event ${eventId}: id=${yookassaPayment.id}, status=${yookassaPayment.status}, has_confirmation_url=${!!yookassaPayment.confirmation_url}`
      );
    } catch (firstError) {
      const firstMsg = firstError instanceof Error ? firstError.message : String(firstError);
      this.logger.error(`YooKassa API call failed for event ${eventId}: ${firstMsg}`);

      if (savedCardToken) {
        // Recovery attempt: cardToken might still be the 1-rub payment ID (not the saved method ID).
        const paymentMethod = await this.paymentMethodRepository.findOne({
          where: { cardToken: savedCardToken, userId },
        });
        const recovered = paymentMethod ? await this.tryRecoverCardToken(paymentMethod) : false;
        if (recovered) {
          try {
            const eventPayerRetry = await this.userRepository.findOne({ where: { id: userId } });
            yookassaPayment = await this.yookassaService.createSessionPayment({
              amount: Number(event.price),
              paymentMethodToken: paymentMethod!.cardToken,
              description: `Оплата мероприятия: ${event.title}`,
              paymentId: userEvent.id,
              returnUrl,
              metadataType: 'event_payment',
              customerEmail: eventPayerRetry?.email,
            });
            this.logger.log(`YooKassa payment created after cardToken recovery: id=${yookassaPayment.id}, status=${yookassaPayment.status}`);
          } catch (retryError) {
            const retryMsg = retryError instanceof Error ? retryError.message : String(retryError);
            this.logger.error(`YooKassa retry also failed after recovery: ${retryMsg}`);
            throw new InternalServerErrorException(`Ошибка создания платежа: ${retryMsg}`);
          }
        } else {
          throw new InternalServerErrorException(`Ошибка создания платежа: ${firstMsg}`);
        }
      } else {
        throw new InternalServerErrorException(`Ошибка создания платежа: ${firstMsg}`);
      }
    }

    // Store YooKassa payment ID for later status polling.
    // Isolated from the main flow — if the column doesn't exist yet (migration pending),
    // we still return the confirmationUrl so the user can complete 3DS.
    try {
      await this.userEventRepository.update(userEvent.id, {
        yookassaPaymentId: yookassaPayment.id,
      });
    } catch (dbErr) {
      this.logger.error(
        `Failed to store yookassaPaymentId for userEvent ${userEvent.id} — migration may not have run yet. Webhook will still update paymentStatus. Error: ${(dbErr as Error).message}`
      );
    }

    if (yookassaPayment.status === 'succeeded') {
      await this.userEventRepository.update(userEvent.id, {
        paymentStatus: UserEventPaymentStatus.PAID,
        status: ParticipationStatus.REGISTERED,
      });
      return { status: 'succeeded', message: 'Оплата прошла успешно', yookassaPaymentId: yookassaPayment.id };
    }

    return {
      status: yookassaPayment.status,
      confirmationUrl: yookassaPayment.confirmation_url,
      message: 'Требуется подтверждение оплаты',
      yookassaPaymentId: yookassaPayment.id,
    };
  }

  /**
   * Resolves the payment method for a user.
   * If the method is PENDING (YooKassa webhook never arrived after binding),
   * queries YooKassa to check if the binding actually succeeded and heals the record.
   */
  private async resolvePaymentMethod(userId: string, paymentMethodId?: string): Promise<PaymentMethod> {
    let paymentMethod: PaymentMethod | null;

    if (paymentMethodId) {
      paymentMethod = await this.paymentMethodRepository.findOne({
        where: { id: paymentMethodId, userId },
      });
    } else {
      const user = await this.userRepository.findOne({ where: { id: userId } });
      if (!user?.defaultPaymentMethodId) {
        throw new BadRequestException('Не выбран способ оплаты');
      }
      paymentMethod = await this.paymentMethodRepository.findOne({
        where: { id: user.defaultPaymentMethodId, userId },
      });
    }

    if (!paymentMethod) throw new NotFoundException('Способ оплаты не найден');

    // Auto-heal: if PENDING, try to recover from YooKassa (webhook may not have arrived)
    if (paymentMethod.status === PaymentMethodStatus.PENDING) {
      this.logger.warn(
        `Payment method ${paymentMethod.id} is PENDING — attempting auto-heal from YooKassa`
      );
      await this.tryRecoverCardToken(paymentMethod);
    }

    if (paymentMethod.status !== PaymentMethodStatus.ACTIVE) {
      throw new BadRequestException(
        'Способ оплаты не активен. Удалите карту и привяжите заново.'
      );
    }

    return paymentMethod;
  }

  /**
   * Attempts to recover the correct cardToken (saved payment_method_id) from the original
   * 1-ruble binding payment stored in yookassaPaymentId. Updates the DB record on success.
   * Returns true if recovery succeeded.
   */
  private async tryRecoverCardToken(paymentMethod: PaymentMethod): Promise<boolean> {
    if (!paymentMethod.yookassaPaymentId) return false;

    try {
      const originalPayment = await this.yookassaService.getPayment(paymentMethod.yookassaPaymentId);
      const pmId = originalPayment.payment_method?.id;

      if (!pmId || pmId === paymentMethod.cardToken) return false;

      this.logger.log(
        `Recovering cardToken for pm ${paymentMethod.id}: ${paymentMethod.cardToken?.substring(0, 8)}... → ${pmId.substring(0, 8)}...`
      );

      const card = originalPayment.payment_method?.card;
      await this.paymentMethodRepository.update(paymentMethod.id, {
        cardToken: pmId,
        yookassaPaymentId: pmId,
        status: PaymentMethodStatus.ACTIVE,
        ...(card && {
          cardMasked: `${card.first6}******${card.last4}`,
          cardType: card.card_type,
          expiryMonth: card.expiry_month,
          expiryYear: card.expiry_year,
        }),
      });

      paymentMethod.cardToken = pmId;
      paymentMethod.status = PaymentMethodStatus.ACTIVE;

      // Set as default if this is the first active card
      const activeCount = await this.paymentMethodRepository.count({
        where: { userId: paymentMethod.userId, status: PaymentMethodStatus.ACTIVE },
      });
      if (activeCount === 1) {
        await this.userRepository.update(paymentMethod.userId, {
          defaultPaymentMethodId: paymentMethod.id,
        });
      }

      return true;
    } catch (err) {
      this.logger.warn(
        `cardToken recovery failed for pm ${paymentMethod.id}: ${(err as Error).message}`
      );
      return false;
    }
  }

  /**
   * Tries to activate a PENDING payment method via YooKassa (webhook may not have arrived).
   * Returns the same object (now ACTIVE) on success, or null if recovery failed.
   */
  private async tryHealPaymentMethod(pm: PaymentMethod): Promise<PaymentMethod | null> {
    const recovered = await this.tryRecoverCardToken(pm);
    if (recovered && pm.status === PaymentMethodStatus.ACTIVE) {
      return pm;
    }
    this.logger.warn(`Payment method ${pm.id} is PENDING and could not be healed — using redirect payment`);
    return null;
  }

  /**
   * Refunds a paid event registration via YooKassa.
   * Called only when the cancellation is more than 24 hours before the event.
   */
  async refundEventPayment(userEventId: string): Promise<{ refundId: string }> {
    const userEvent = await this.userEventRepository.findOne({
      where: { id: userEventId },
      relations: ['event'],
    });

    if (!userEvent) throw new NotFoundException('Регистрация не найдена');
    if (userEvent.paymentStatus !== UserEventPaymentStatus.PAID) {
      throw new BadRequestException('Платёж не был совершён, возврат невозможен');
    }
    if (!userEvent.yookassaPaymentId) {
      throw new BadRequestException('Идентификатор платежа ЮКассы не найден');
    }

    const event = userEvent.event;
    const amount = Number(event?.price ?? 0);

    const refund = await this.yookassaService.createRefund({
      yookassaPaymentId: userEvent.yookassaPaymentId,
      amount,
      description: `Возврат за мероприятие: ${event?.title ?? userEventId}`,
    });

    await this.userEventRepository.update(userEventId, {
      paymentStatus: UserEventPaymentStatus.REFUNDED,
      yookassaRefundId: refund.id,
      refundedAt: new Date(),
    });

    this.logger.log(`Event refund ${refund.id} created for userEvent ${userEventId}`);
    return { refundId: refund.id };
  }

  /**
   * Refunds a paid session via YooKassa.
   * Called only when the cancellation is more than 24 hours before the session.
   */
  async refundSessionPayment(sessionId: string): Promise<{ refundId: string } | null> {
    const payment = await this.paymentRepository.findOne({
      where: { sessionId, status: PaymentStatus.SUCCESS },
      relations: ['session'],
    });

    if (!payment) {
      this.logger.log(`No successful payment found for session ${sessionId} — no refund needed`);
      return null;
    }

    if (!payment.providerPaymentId) {
      this.logger.warn(`Payment ${payment.id} has no providerPaymentId — cannot refund`);
      return null;
    }

    const refund = await this.yookassaService.createRefund({
      yookassaPaymentId: payment.providerPaymentId,
      amount: Number(payment.amount),
      description: `Возврат за отменённую сессию ${sessionId}`,
    });

    await this.paymentRepository.update(payment.id, {
      status: PaymentStatus.REFUNDED,
      yookassaRefundId: refund.id,
      refundedAt: new Date(),
    });

    this.logger.log(`Session refund ${refund.id} created for session ${sessionId}`);
    return { refundId: refund.id };
  }

  /**
   * Handles payout.succeeded / payout.canceled / payout.failed webhooks from YooKassa.
   */
  async handlePayoutWebhook(yookassaPayoutId: string, status: string, errorDescription?: string): Promise<void> {
    const payout = await this.tutorPayoutRepository.findOne({
      where: { yookassaPayoutId },
    });

    if (!payout) {
      this.logger.warn(`Payout webhook received for unknown yookassaPayoutId: ${yookassaPayoutId}`);
      return;
    }

    if (status === 'succeeded') {
      await this.tutorPayoutRepository.update(payout.id, {
        status: PayoutStatus.SUCCEEDED,
        processedAt: new Date(),
      });
      this.logger.log(`Payout ${payout.id} marked as SUCCEEDED via webhook`);
    } else if (status === 'canceled' || status === 'failed') {
      await this.tutorPayoutRepository.update(payout.id, {
        status: PayoutStatus.FAILED,
        errorMessage: errorDescription ?? `Canceled by YooKassa (status: ${status})`,
      });
      this.logger.log(`Payout ${payout.id} marked as FAILED via webhook`);
    } else {
      this.logger.warn(`Unhandled payout webhook status: ${status} for payout ${payout.id}`);
    }
  }
}
