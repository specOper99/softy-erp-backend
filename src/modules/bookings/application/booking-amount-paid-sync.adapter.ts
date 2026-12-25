import { Injectable } from '@nestjs/common';
import { EntityManager } from 'typeorm';
import { MathUtils } from '../../../common/utils/math.utils';
import { Invoice, InvoiceStatus } from '../../finance/domain/entities/invoice.entity';
import { TransactionType } from '../../finance/domain/enums/transaction-type.enum';
import { Booking } from '../domain/entities/booking.entity';
import type { BookingAmountPaidSyncPort } from './ports/booking-amount-paid-sync.port';

@Injectable()
export class BookingAmountPaidSyncAdapter implements BookingAmountPaidSyncPort {
  async syncOnTransactionVoid(
    manager: EntityManager,
    params: {
      bookingId: string;
      tenantId: string;
      transactionType: TransactionType;
      transactionAmount: number;
    },
  ): Promise<void> {
    // Only payments and refunds move a booking's balance; an expense linked to it does not.
    const isRefund = params.transactionType === TransactionType.REFUND;
    const amount = Math.abs(Number(params.transactionAmount) || 0);
    if (amount === 0 || (!isRefund && params.transactionType !== TransactionType.INCOME)) {
      return;
    }

    const lockedBooking = await manager.findOne(Booking, {
      where: { id: params.bookingId, tenantId: params.tenantId },
      lock: { mode: 'pessimistic_write' },
    });
    if (!lockedBooking) {
      return;
    }

    const paid = Number(lockedBooking.amountPaid || 0);
    const refunded = Number(lockedBooking.refundAmount || 0);
    // INCOME void reduces paid; REFUND void restores paid and takes back the refund.
    const newPaid = isRefund ? MathUtils.add(paid, amount) : Math.max(0, MathUtils.subtract(paid, amount));
    const newRefundAmount = isRefund ? Math.max(0, MathUtils.subtract(refunded, amount)) : refunded;
    lockedBooking.amountPaid = newPaid;
    lockedBooking.paymentStatus = lockedBooking.derivePaymentStatus();
    await manager.update(
      Booking,
      { id: lockedBooking.id, tenantId: lockedBooking.tenantId },
      {
        amountPaid: newPaid,
        refundAmount: newRefundAmount,
        paymentStatus: lockedBooking.paymentStatus,
        updatedAt: new Date(),
      },
    );
    await this.syncInvoice(manager, params, isRefund, amount);
  }

  private async syncInvoice(
    manager: EntityManager,
    params: { bookingId: string; tenantId: string },
    isRefund: boolean,
    amount: number,
  ): Promise<void> {
    const invoice = await manager.findOne(Invoice, {
      where: { bookingId: params.bookingId, tenantId: params.tenantId },
      lock: { mode: 'pessimistic_write' },
    });
    if (!invoice || invoice.status === InvoiceStatus.CANCELLED || invoice.status === InvoiceStatus.VOID) {
      return;
    }

    if (isRefund) {
      invoice.recordPayment(amount);
    } else {
      // An invoice that missed the payment has nothing to take back.
      const recorded = Math.min(amount, Number(invoice.amountPaid) || 0);
      if (recorded <= 0) {
        return;
      }
      invoice.recordRefund(recorded);
    }
    await manager.save(invoice);
  }
}
