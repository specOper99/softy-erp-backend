import type { EntityManager } from 'typeorm';
import type { TransactionType } from '../../../finance/domain/enums/transaction-type.enum';

export const BOOKING_AMOUNT_PAID_SYNC_PORT = Symbol('BOOKING_AMOUNT_PAID_SYNC_PORT');

/**
 * Finance void path syncs booking.amountPaid via this port (owned by bookings).
 * Keeps Booking entity writes out of finance domain.
 */
export interface BookingAmountPaidSyncPort {
  syncOnTransactionVoid(
    manager: EntityManager,
    params: {
      bookingId: string;
      tenantId: string;
      transactionType: TransactionType;
      transactionAmount: number;
    },
  ): Promise<void>;
}
