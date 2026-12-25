import type { EntityManager } from 'typeorm';
import type { Transaction } from '../../domain/entities/transaction.entity';
import type { TransactionType } from '../../domain/enums/transaction-type.enum';

export const FINANCE_POSTING_PORT = Symbol('FINANCE_POSTING_PORT');

/**
 * Cross-module finance posting seam (OMC). Bookings call this instead of FinanceService.
 * Ledger math stays inside FinanceService — this port is structural only.
 */
export interface FinancePostingPort {
  createTransactionWithManager(
    manager: EntityManager,
    data: {
      type: TransactionType;
      amount: number;
      category?: string;
      bookingId?: string;
      taskId?: string;
      payoutId?: string;
      description?: string;
      transactionDate: Date;
      revenueAccountCode?: string;
      paymentMethod?: string;
      reference?: string;
      idempotencyKey?: string;
    },
  ): Promise<Transaction>;

  notifyTransactionCreated(savedTransaction: Transaction, reversalOfId?: string): Promise<void>;

  transferPendingCommission(
    manager: EntityManager,
    oldUserId: string | null,
    newUserId: string | undefined,
    commissionAmount: number,
  ): Promise<void>;

  findTransactionsByBookingId(bookingId: string, tenantId: string): Promise<Transaction[]>;
}
