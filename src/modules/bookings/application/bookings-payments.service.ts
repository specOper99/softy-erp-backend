import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { DataSource, EntityManager, QueryFailedError } from 'typeorm';
import { OutboxEvent } from '../../../common/entities/outbox-event.entity';
import { isPostgresUniqueViolation } from '../../../common/utils/error.util';
import { MathUtils } from '../../../common/utils/math.utils';
import { Invoice } from '../../finance/domain/entities/invoice.entity';
import { Transaction } from '../../finance/domain/entities/transaction.entity';
import { TransactionType } from '../../finance/domain/enums/transaction-type.enum';
import { FINANCE_POSTING_PORT, type FinancePostingPort } from '../../finance/application/ports/finance-posting.port';
import { User } from '../../users/domain/entities/user.entity';
import { MarkBookingPaidDto, RecordPaymentDto, RefundBookingDto } from '../api/dto';
import { Booking } from '../domain/entities/booking.entity';
import { BookingStatus } from '../domain/enums/booking-status.enum';
import { BookingsService } from './bookings.service';

/** Internal options: settleRemaining resolves amount under the booking lock. */
type RecordPaymentInput = RecordPaymentDto & { settleRemaining?: boolean };

interface PostedTransaction {
  transaction: Transaction;
  /** An earlier request with the same key posted it. */
  replay: boolean;
}

@Injectable()
export class BookingsPaymentsService {
  constructor(
    private readonly bookingsService: BookingsService,
    @Inject(FINANCE_POSTING_PORT) private readonly financeService: FinancePostingPort,
    private readonly dataSource: DataSource,
  ) {}

  private assertBookingAcceptsPayment(booking: Booking, errorCode: string): void {
    if (booking.status !== BookingStatus.CONFIRMED && booking.status !== BookingStatus.COMPLETED) {
      throw new BadRequestException(errorCode);
    }
  }

  /** The entry an earlier request with this key already posted, if any. */
  private async findReplayedTransaction(
    manager: EntityManager,
    lockedBooking: Booking,
    type: TransactionType,
    idempotencyKey: string | undefined,
  ): Promise<Transaction | null> {
    if (!idempotencyKey) {
      return null;
    }

    const existing = await manager.findOne(Transaction, {
      where: { tenantId: lockedBooking.tenantId, idempotencyKey },
    });
    if (!existing) {
      return null;
    }
    if (existing.bookingId === lockedBooking.id && existing.type === type) {
      return existing;
    }
    throw new ConflictException('booking.payment_idempotency_conflict');
  }

  private resolvePaymentAmount(dto: RecordPaymentInput, lockedBooking: Booking): number {
    const currentPaid = Number(lockedBooking.amountPaid || 0);
    const totalPrice = Number(lockedBooking.totalPrice || 0);
    const remaining = MathUtils.subtract(totalPrice, currentPaid);
    const amount = dto.settleRemaining ? remaining : dto.amount;

    if (dto.settleRemaining && remaining <= 0) {
      throw new BadRequestException('booking.already_fully_paid');
    }
    if (amount > remaining) {
      throw new BadRequestException('booking.payment_exceeds_balance_due');
    }
    if (amount <= 0) {
      throw new BadRequestException('booking.payment_amount_must_be_positive');
    }

    return amount;
  }

  private async applyInvoicePayment(manager: EntityManager, lockedBooking: Booking, amount: number): Promise<void> {
    const invoice = await manager.findOne(Invoice, {
      where: { bookingId: lockedBooking.id, tenantId: lockedBooking.tenantId },
      lock: { mode: 'pessimistic_write' },
    });
    if (invoice) {
      invoice.recordPayment(amount);
      await manager.save(invoice);
    }
  }

  private async applyInvoiceRefund(manager: EntityManager, lockedBooking: Booking, amount: number): Promise<void> {
    const invoice = await manager.findOne(Invoice, {
      where: { bookingId: lockedBooking.id, tenantId: lockedBooking.tenantId },
      lock: { mode: 'pessimistic_write' },
    });
    if (invoice) {
      invoice.recordRefund(amount);
      await manager.save(invoice);
    }
  }

  private async writePaymentRecordedOutbox(
    manager: EntityManager,
    lockedBooking: Booking,
    client: Booking['client'] | undefined,
    amount: number,
    dto: RecordPaymentInput,
    newPaid: number,
  ): Promise<void> {
    await manager.save(OutboxEvent, {
      aggregateId: lockedBooking.id,
      aggregateType: 'Booking',
      type: 'PaymentRecordedEvent',
      tenantId: lockedBooking.tenantId,
      occurredAt: new Date(),
      payload: {
        bookingId: lockedBooking.id,
        tenantId: lockedBooking.tenantId,
        clientEmail: client?.email || '',
        clientName: client?.name || '',
        eventDate: lockedBooking.eventDate,
        amount,
        paymentMethod: dto.paymentMethod || 'Manual',
        reference: dto.reference || '',
        totalPrice: Number(lockedBooking.totalPrice),
        amountPaid: Number(newPaid),
      },
    });
  }

  private async executePaymentInTx(
    manager: EntityManager,
    booking: Booking,
    dto: RecordPaymentInput,
  ): Promise<PostedTransaction> {
    const lockedBooking = await manager.findOne(Booking, {
      where: { id: booking.id, tenantId: booking.tenantId },
      lock: { mode: 'pessimistic_write' },
    });

    if (!lockedBooking) {
      throw new NotFoundException('bookings.not_found');
    }

    const replayed = await this.findReplayedTransaction(
      manager,
      lockedBooking,
      TransactionType.INCOME,
      dto.idempotencyKey,
    );
    if (replayed) {
      return { transaction: replayed, replay: true };
    }

    // The caller's check ran before the lock; a cancel may have got there first.
    this.assertBookingAcceptsPayment(lockedBooking, 'booking.payment_only_confirmed_or_completed');

    const amount = this.resolvePaymentAmount(dto, lockedBooking);
    const currentPaid = Number(lockedBooking.amountPaid || 0);

    const paymentTx = await this.financeService.createTransactionWithManager(manager, {
      type: TransactionType.INCOME,
      amount,
      description: `Payment for booking ${booking.client?.name || 'Client'} - ${dto.paymentMethod || 'Manual'}`,
      bookingId: lockedBooking.id,
      category: 'Booking Payment',
      transactionDate: dto.transactionDate ? new Date(dto.transactionDate) : new Date(),
      paymentMethod: dto.paymentMethod,
      reference: dto.reference,
      idempotencyKey: dto.idempotencyKey,
    });

    const newPaid = MathUtils.add(currentPaid, amount);
    lockedBooking.amountPaid = newPaid;
    const newPaymentStatus = lockedBooking.derivePaymentStatus();

    await manager.update(
      Booking,
      { id: lockedBooking.id, tenantId: lockedBooking.tenantId },
      {
        amountPaid: newPaid,
        paymentStatus: newPaymentStatus,
        updatedAt: new Date(),
      },
    );

    booking.amountPaid = newPaid;

    await this.applyInvoicePayment(manager, lockedBooking, amount);
    await this.writePaymentRecordedOutbox(manager, lockedBooking, booking.client, amount, dto, newPaid);

    return { transaction: paymentTx, replay: false };
  }

  async recordPayment(id: string, dto: RecordPaymentInput, user: User): Promise<void> {
    const booking = await this.bookingsService.findOne(id, user);
    this.assertBookingAcceptsPayment(booking, 'booking.payment_only_confirmed_or_completed');

    await this.postOnce(dto.idempotencyKey, (manager) => this.executePaymentInTx(manager, booking, dto));
  }

  private async postOnce(
    idempotencyKey: string | undefined,
    post: (manager: EntityManager) => Promise<PostedTransaction>,
  ): Promise<void> {
    let result: PostedTransaction;
    try {
      result = await this.dataSource.transaction(post);
    } catch (error) {
      if (error instanceof QueryFailedError && isPostgresUniqueViolation(error) && idempotencyKey) {
        throw new ConflictException('booking.payment_idempotency_conflict');
      }
      throw error;
    }

    if (!result.replay) {
      await this.financeService.notifyTransactionCreated(result.transaction);
    }
  }

  private async writeRefundRecordedOutbox(
    manager: EntityManager,
    lockedBooking: Booking,
    client: Booking['client'] | undefined,
    dto: RefundBookingDto,
    newAmountPaid: number,
    newRefundAmount: number,
  ): Promise<void> {
    await manager.save(OutboxEvent, {
      aggregateId: lockedBooking.id,
      aggregateType: 'Booking',
      type: 'RefundRecordedEvent',
      tenantId: lockedBooking.tenantId,
      occurredAt: new Date(),
      payload: {
        bookingId: lockedBooking.id,
        tenantId: lockedBooking.tenantId,
        clientEmail: client?.email || '',
        clientName: client?.name || '',
        eventDate: lockedBooking.eventDate,
        amount: dto.amount,
        paymentMethod: dto.paymentMethod || 'Manual',
        reason: dto.reason || '',
        totalPrice: Number(lockedBooking.totalPrice),
        amountPaid: Number(newAmountPaid),
        refundAmount: Number(newRefundAmount),
      },
    });
  }

  private async executeRefundInTx(
    manager: EntityManager,
    booking: Booking,
    dto: RefundBookingDto,
  ): Promise<PostedTransaction> {
    const lockedBooking = await manager.findOne(Booking, {
      where: { id: booking.id, tenantId: booking.tenantId },
      lock: { mode: 'pessimistic_write' },
    });

    if (!lockedBooking) {
      throw new NotFoundException('bookings.not_found');
    }

    const replayed = await this.findReplayedTransaction(
      manager,
      lockedBooking,
      TransactionType.REFUND,
      dto.idempotencyKey,
    );
    if (replayed) {
      return { transaction: replayed, replay: true };
    }

    this.assertBookingAcceptsPayment(lockedBooking, 'booking.refund_only_confirmed_or_completed');

    const amountPaid = Number(lockedBooking.amountPaid || 0);
    if (dto.amount > amountPaid) {
      throw new BadRequestException('booking.refund_exceeds_amount_paid');
    }

    const refundTx = await this.financeService.createTransactionWithManager(manager, {
      type: TransactionType.REFUND,
      amount: dto.amount,
      category: 'Booking Refund',
      bookingId: lockedBooking.id,
      paymentMethod: dto.paymentMethod,
      description: dto.reason,
      transactionDate: dto.transactionDate ? new Date(dto.transactionDate) : new Date(),
      idempotencyKey: dto.idempotencyKey,
    });

    const newAmountPaid = MathUtils.subtract(amountPaid, dto.amount);
    const currentRefund = Number(lockedBooking.refundAmount || 0);
    const newRefundAmount = MathUtils.add(currentRefund, dto.amount);

    lockedBooking.amountPaid = newAmountPaid;
    lockedBooking.refundAmount = newRefundAmount;
    lockedBooking.paymentStatus = lockedBooking.derivePaymentStatus();

    await manager.save(lockedBooking);
    await this.applyInvoiceRefund(manager, lockedBooking, dto.amount);
    await this.writeRefundRecordedOutbox(manager, lockedBooking, booking.client, dto, newAmountPaid, newRefundAmount);

    return { transaction: refundTx, replay: false };
  }

  async recordRefund(id: string, dto: RefundBookingDto, user: User): Promise<void> {
    const booking = await this.bookingsService.findOne(id, user);
    this.assertBookingAcceptsPayment(booking, 'booking.refund_only_confirmed_or_completed');

    await this.postOnce(dto.idempotencyKey, (manager) => this.executeRefundInTx(manager, booking, dto));
  }

  async getBookingTransactions(id: string, user?: User): Promise<Transaction[]> {
    const booking = await this.bookingsService.findOne(id, user);
    return this.financeService.findTransactionsByBookingId(booking.id, booking.tenantId);
  }

  async markAsPaid(id: string, dto: MarkBookingPaidDto, user: User): Promise<void> {
    await this.recordPayment(
      id,
      {
        amount: 0,
        paymentMethod: dto.paymentMethod,
        reference: dto.reference,
        transactionDate: dto.transactionDate,
        settleRemaining: true,
      },
      user,
    );
  }
}
