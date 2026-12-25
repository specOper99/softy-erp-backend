import { Inject, Injectable } from '@nestjs/common';
import { EntityManager } from 'typeorm';
import { MathUtils } from '../../../common/utils/math.utils';
import { FINANCE_POSTING_PORT, type FinancePostingPort } from '../../finance/application/ports/finance-posting.port';
import { Invoice } from '../../finance/domain/entities/invoice.entity';
import { Transaction } from '../../finance/domain/entities/transaction.entity';
import { TransactionType } from '../../finance/domain/enums/transaction-type.enum';
import { TaskAssignee } from '../../tasks/domain/entities/task-assignee.entity';
import { Task } from '../../tasks/domain/entities/task.entity';
import { getCommissionHolders, getCreditedPending } from '../../tasks/domain/helpers/pending-commission.helper';
import { Booking } from '../domain/entities/booking.entity';

export type ConfirmDepositResult = {
  depositTx: Transaction | null;
  transactionId: string | null;
};

/**
 * Booking-side finance effects: deposit on confirm, cancel reversal,
 * commission transfer, invoice cancel sync.
 */
@Injectable()
export class BookingFinanceEffectsService {
  constructor(@Inject(FINANCE_POSTING_PORT) private readonly financeService: FinancePostingPort) {}

  /**
   * Posts remaining deposit as INCOME when confirm settles unpaid deposit.
   * Updates booking.amountPaid / paymentStatus on the in-memory entity (caller saves).
   */
  async applyConfirmDeposit(manager: EntityManager, booking: Booking): Promise<ConfirmDepositResult> {
    const depositAmount = Number(booking.depositAmount) || 0;
    const alreadyPaid = Number(booking.amountPaid) || 0;

    if (depositAmount <= 0 || alreadyPaid >= depositAmount) {
      return { depositTx: null, transactionId: null };
    }

    const remainingDeposit = MathUtils.subtract(depositAmount, alreadyPaid);

    const depositTx = await this.financeService.createTransactionWithManager(manager, {
      type: TransactionType.INCOME,
      amount: remainingDeposit,
      category: 'Booking Deposit',
      bookingId: booking.id,
      description: `Deposit payment on confirm: ${booking.client?.name || 'Unknown Client'} - ${booking.servicePackage?.name}`,
      transactionDate: new Date(),
      revenueAccountCode: booking.servicePackage?.revenueAccountCode,
    });

    booking.amountPaid = MathUtils.add(alreadyPaid, remainingDeposit);
    booking.paymentStatus = booking.derivePaymentStatus();

    return { depositTx, transactionId: depositTx.id };
  }

  /**
   * Takes back the pending commission that cancelled booking tasks were credited with. Tasks assigned before
   * pending was tracked may hold less than their snapshot, which must not block the cancellation.
   */
  async reverseTaskCommissions(manager: EntityManager, tenantId: string, bookingTasks: Task[]): Promise<void> {
    const taskIds = bookingTasks.map((task) => task.id);
    const taskAssigneesByTaskId = new Map<string, TaskAssignee[]>();

    if (taskIds.length > 0) {
      const taskAssignees = await manager.find(TaskAssignee, {
        where: taskIds.map((taskId) => ({ tenantId, taskId })),
      });

      for (const assignee of taskAssignees) {
        const existing = taskAssigneesByTaskId.get(assignee.taskId) ?? [];
        existing.push(assignee);
        taskAssigneesByTaskId.set(assignee.taskId, existing);
      }
    }

    const amountByUser = new Map<string, number>();
    for (const task of bookingTasks) {
      for (const holder of getCommissionHolders(task, taskAssigneesByTaskId.get(task.id) ?? [])) {
        if (holder.amount > 0) {
          amountByUser.set(holder.userId, MathUtils.add(amountByUser.get(holder.userId) ?? 0, holder.amount));
        }
      }
    }

    const credited = await getCreditedPending(manager, tenantId, amountByUser, taskIds);
    for (const userId of [...credited.keys()].sort((a, b) => a.localeCompare(b))) {
      const amount = credited.get(userId) ?? 0;
      if (amount > 0) {
        await this.financeService.transferPendingCommission(manager, userId, undefined, amount);
      }
    }
  }

  /**
   * Net INCOME−REFUND reversal TX for cancel. Caller clears booking.amountPaid.
   */
  async applyCancelReversal(manager: EntityManager, tenantId: string, booking: Booking): Promise<Transaction | null> {
    const ledgerRows = await manager.find(Transaction, {
      where: {
        tenantId,
        bookingId: booking.id,
      },
    });

    // A voided row and the row that reverses it cancel each other out, so neither counts.
    const activeRows = ledgerRows.filter((tx) => !tx.voidedAt && tx.reversalOfId == null);

    const netIncome = activeRows.reduce((sum, tx) => {
      const amount = Number(tx.amount) || 0;
      if (tx.type === TransactionType.INCOME) return MathUtils.add(sum, amount);
      if (tx.type === TransactionType.REFUND) return MathUtils.subtract(sum, Math.abs(amount));
      return sum;
    }, 0);

    const hasExistingReversal = activeRows.some((tx) => tx.category === 'Booking Reversal');

    if (netIncome <= 0 || hasExistingReversal) {
      return null;
    }

    return this.financeService.createTransactionWithManager(manager, {
      type: TransactionType.INCOME,
      amount: -netIncome,
      category: 'Booking Reversal',
      bookingId: booking.id,
      description: `Booking cancellation reversal: ${booking.client?.name || 'Unknown Client'}`,
      transactionDate: new Date(),
    });
  }

  /** Sync invoice document snapshot when booking is cancelled. */
  async cancelLinkedInvoice(manager: EntityManager, tenantId: string, bookingId: string): Promise<void> {
    const invoice = await manager.findOne(Invoice, {
      where: { bookingId, tenantId },
      lock: { mode: 'pessimistic_write' },
    });
    if (invoice) {
      invoice.cancel();
      await manager.save(invoice);
    }
  }
}
