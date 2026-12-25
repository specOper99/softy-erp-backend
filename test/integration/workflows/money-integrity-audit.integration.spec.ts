import { randomUUID } from 'node:crypto';
import type { DataSource } from 'typeorm';
import { MONEY_CHECKS, runMoneyIntegrityChecks } from '../../../scripts/audit/money-integrity';
import type { Booking } from '../../../src/modules/bookings/domain/entities/booking.entity';
import { BookingStatus } from '../../../src/modules/bookings/domain/enums/booking-status.enum';
import { EmployeeWallet } from '../../../src/modules/finance/domain/entities/employee-wallet.entity';
import { Invoice } from '../../../src/modules/finance/domain/entities/invoice.entity';
import { Payout } from '../../../src/modules/finance/domain/entities/payout.entity';
import {
  RecurringFrequency,
  RecurringStatus,
  RecurringTransaction,
} from '../../../src/modules/finance/domain/entities/recurring-transaction.entity';
import { PayoutStatus } from '../../../src/modules/finance/domain/enums/payout-status.enum';
import { TransactionType } from '../../../src/modules/finance/domain/enums/transaction-type.enum';
import { Task } from '../../../src/modules/tasks/domain/entities/task.entity';
import { TaskStatus } from '../../../src/modules/tasks/domain/enums/task-status.enum';
import { User } from '../../../src/modules/users/domain/entities/user.entity';
import { Role } from '../../../src/modules/users/domain/enums/role.enum';
import { createTestDataSource } from '../../utils/create-test-datasource';
import { seedBooking, seedLedgerRow, seedTenant } from '../../utils/finance-harness';

const JAN = '2026-01-15T10:00:00Z';

describe('Money integrity audit (real database)', () => {
  let dataSource: DataSource;
  let tenantId: string;

  beforeAll(async () => {
    dataSource = await createTestDataSource().initialize();
  });
  afterAll(async () => {
    await dataSource?.destroy();
  });
  beforeEach(async () => {
    tenantId = await seedTenant(dataSource);
  });

  /** Findings of this test's tenant, by check name. Other suites share the database. */
  const audit = async (): Promise<Record<string, Array<Record<string, unknown>>>> => {
    const results = await runMoneyIntegrityChecks(dataSource);
    expect(results).toHaveLength(MONEY_CHECKS.length);
    return Object.fromEntries(
      results
        .map(({ name, rows }) => [name, rows.filter((row) => row.tenant_id === tenantId)] as const)
        .filter(([, rows]) => rows.length > 0),
    );
  };

  const seedPayout = (status: PayoutStatus) =>
    dataSource.getRepository(Payout).save({
      tenantId,
      amount: 500,
      commissionAmount: 0,
      payoutDate: new Date(JAN),
      status,
      idempotencyKey: randomUUID(),
    });

  const seedInvoice = (booking: Booking, overrides: Partial<Invoice> = {}) =>
    dataSource.getRepository(Invoice).save({
      tenantId,
      invoiceNumber: `INV-${randomUUID()}`,
      bookingId: booking.id,
      clientId: booking.clientId,
      issueDate: new Date(JAN),
      dueDate: new Date(JAN),
      items: [],
      subTotal: 1000,
      taxRate: 0,
      taxTotal: 0,
      totalAmount: 1000,
      amountPaid: 0,
      balanceDue: 1000,
      ...overrides,
    });

  const seedWallet = async (pendingBalance: number) => {
    const user = await dataSource
      .getRepository(User)
      .save({ email: `${randomUUID()}@test.local`, passwordHash: 'hash', role: Role.FIELD_STAFF, tenantId });
    await dataSource
      .getRepository(EmployeeWallet)
      .save({ tenantId, userId: user.id, pendingBalance, payableBalance: 0 });
    return user.id;
  };

  it('reports nothing for consistent data', async () => {
    const payout = await seedPayout(PayoutStatus.COMPLETED);
    await seedLedgerRow(dataSource, tenantId, {
      type: TransactionType.PAYROLL,
      amount: 500,
      payoutId: payout.id,
      transactionDate: JAN,
    });
    const booking = await seedBooking(dataSource, tenantId, { amountPaid: 250 });
    const row = { bookingId: booking.id, transactionDate: JAN };
    await seedLedgerRow(dataSource, tenantId, { ...row, type: TransactionType.INCOME, amount: 300 });
    await seedLedgerRow(dataSource, tenantId, { ...row, type: TransactionType.REFUND, amount: 50 });
    const voided = await seedLedgerRow(dataSource, tenantId, {
      ...row,
      type: TransactionType.INCOME,
      amount: 70,
      voidedAt: new Date(),
    });
    await seedLedgerRow(dataSource, tenantId, {
      ...row,
      type: TransactionType.INCOME,
      amount: -70,
      reversalOfId: voided.id,
    });
    await seedInvoice(booking, { amountPaid: 250, balanceDue: 750 });
    const userId = await seedWallet(40);
    await dataSource.getRepository(Task).save({
      tenantId,
      bookingId: booking.id,
      assignedUserId: userId,
      status: TaskStatus.PENDING,
      commissionSnapshot: 40,
    });

    await expect(audit()).resolves.toEqual({});
  });

  it('reports a doubled payroll posting and an expense for a failed payout', async () => {
    const paid = await seedPayout(PayoutStatus.COMPLETED);
    const failed = await seedPayout(PayoutStatus.FAILED);
    for (const payoutId of [paid.id, paid.id, failed.id]) {
      await seedLedgerRow(dataSource, tenantId, {
        type: TransactionType.PAYROLL,
        amount: 500,
        payoutId,
        transactionDate: JAN,
      });
    }

    await expect(audit()).resolves.toEqual({
      'Payroll posted more than once': [expect.objectContaining({ payout_id: paid.id, live_rows: 2 })],
      'Payroll expense for a payout that was never paid': [expect.objectContaining({ payout_id: failed.id })],
    });
  });

  it('reports bookings and invoices that disagree with the ledger', async () => {
    const drifted = await seedBooking(dataSource, tenantId, { amountPaid: 100 });
    const invoiced = await seedBooking(dataSource, tenantId);
    const invoice = await seedInvoice(invoiced, { totalAmount: 900 });
    const cancelled = await seedBooking(dataSource, tenantId, { status: BookingStatus.CANCELLED, amountPaid: 200 });
    await seedLedgerRow(dataSource, tenantId, {
      type: TransactionType.INCOME,
      amount: 200,
      bookingId: cancelled.id,
      transactionDate: JAN,
    });

    const found = await audit();

    expect(found['Booking amount paid differs from the ledger']).toEqual([
      expect.objectContaining({ booking_id: drifted.id, difference: '100.00' }),
    ]);
    expect(found['Invoice differs from its booking']).toEqual([expect.objectContaining({ invoice_id: invoice.id })]);
    expect(found['Cancelled booking that still has income']).toEqual([
      expect.objectContaining({ booking_id: cancelled.id, residual_income: '200.00' }),
    ]);
  });

  it('reports pending commission no open task explains, and rules the date bug stopped', async () => {
    const userId = await seedWallet(75);
    const rule = {
      tenantId,
      name: 'Rent',
      type: TransactionType.EXPENSE,
      amount: 10,
      category: 'Rent',
      frequency: RecurringFrequency.MONTHLY,
      interval: 1,
      startDate: '2026-01-31',
      nextRunDate: '2026-01-31',
      status: RecurringStatus.FAILED,
    };
    const rules = dataSource.getRepository(RecurringTransaction);
    const stopped = await rules.save({ ...rule, lastError: 'Invalid date passed in to RRule.after' });
    await rules.save({ ...rule, lastError: 'finance.amount_exceeds_maximum' });

    await expect(audit()).resolves.toEqual({
      'Pending commission without an open task': [expect.objectContaining({ user_id: userId, unexplained: '75.00' })],
      'Recurring rule stopped by the old date bug': [expect.objectContaining({ recurring_id: stopped.id })],
    });
  });

  it('cannot write', async () => {
    MONEY_CHECKS.push({ name: 'write', meaning: '', sql: 'DELETE FROM transactions' });
    try {
      await expect(runMoneyIntegrityChecks(dataSource)).rejects.toThrow('read-only transaction');
    } finally {
      MONEY_CHECKS.pop();
    }
  });
});
