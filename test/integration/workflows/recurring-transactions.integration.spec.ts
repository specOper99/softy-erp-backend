import type { DataSource } from 'typeorm';
import { RecurringTransactionService } from '../../../src/modules/finance/application/recurring-transaction.service';
import {
  RecurringFrequency,
  RecurringStatus,
  RecurringTransaction,
} from '../../../src/modules/finance/domain/entities/recurring-transaction.entity';
import { Transaction } from '../../../src/modules/finance/domain/entities/transaction.entity';
import { Currency } from '../../../src/modules/finance/domain/enums/currency.enum';
import { TransactionType } from '../../../src/modules/finance/domain/enums/transaction-type.enum';
import { RecurringTransactionRepository } from '../../../src/modules/finance/infrastructure/recurring-transaction.repository';
import { TenantContextService } from '../../../src/common/services/tenant-context.service';
import { createTestDataSource } from '../../utils/create-test-datasource';
import { createFinanceHarness, openLock, seedTenant } from '../../utils/finance-harness';

describe('Recurring transactions (real database)', () => {
  let dataSource: DataSource;
  let service: RecurringTransactionService;
  let finance: ReturnType<typeof createFinanceHarness>;
  let tenantId: string;

  const rules = () => dataSource.getRepository(RecurringTransaction);
  const createRule = (overrides: Record<string, unknown> = {}) =>
    TenantContextService.run(tenantId, () =>
      service.create({
        name: 'Rent',
        type: TransactionType.EXPENSE,
        amount: 500,
        currency: Currency.IQD,
        department: 'Office',
        frequency: RecurringFrequency.MONTHLY,
        startDate: '2026-01-31',
        ...overrides,
      }),
    );
  /** Run the cron as if it were midnight UTC on `date`. Only `Date` is faked, so database calls still work. */
  const runOn = async (date: string) => {
    jest.useFakeTimers({
      doNotFake: [
        'nextTick',
        'setImmediate',
        'setTimeout',
        'clearTimeout',
        'setInterval',
        'clearInterval',
        'queueMicrotask',
        'hrtime',
        'performance',
      ],
      now: new Date(`${date}T00:00:00Z`),
    });
    try {
      await service.processDueTransactions();
    } finally {
      jest.useRealTimers();
    }
  };
  const postedDays = async () =>
    (await dataSource.getRepository(Transaction).find({ where: { tenantId }, order: { transactionDate: 'ASC' } })).map(
      (row) => row.transactionDate.toISOString().slice(0, 10),
    );

  beforeAll(async () => {
    dataSource = await createTestDataSource().initialize();
  });
  afterAll(async () => dataSource?.destroy());

  beforeEach(async () => {
    await dataSource.query('TRUNCATE TABLE "transactions", "recurring_transactions", "tenants" CASCADE');
    tenantId = await seedTenant(dataSource, { timezone: 'Asia/Baghdad', baseCurrency: Currency.IQD });
    finance = createFinanceHarness(dataSource);
    service = new RecurringTransactionService(
      new RecurringTransactionRepository(rules()),
      finance.financeService,
      dataSource,
      openLock,
      finance.tenantsService,
    );
  });

  it('keeps running past the third month, clamping to month ends', async () => {
    const { id } = await createRule();
    for (const day of ['2026-01-31', '2026-02-28', '2026-03-31', '2026-04-30', '2026-05-31']) await runOn(day);

    expect(await postedDays()).toEqual(['2026-01-31', '2026-02-28', '2026-03-31', '2026-04-30', '2026-05-31']);
    expect(await rules().findOneByOrFail({ id })).toMatchObject({
      status: RecurringStatus.ACTIVE,
      runCount: 5,
      failureCount: 0,
      lastRunDate: '2026-05-31',
      nextRunDate: '2026-06-30',
    });
  });

  it('catches up missed periods, each dated on its own due date, and posts nothing twice', async () => {
    await createRule();
    await runOn('2026-04-10');
    await runOn('2026-04-10');

    expect(await postedDays()).toEqual(['2026-01-31', '2026-02-28', '2026-03-31']);
  });

  it('limits how much one run posts and continues on the next', async () => {
    await createRule({ frequency: RecurringFrequency.DAILY, startDate: '2026-01-01' });
    await runOn('2026-02-09');
    expect(await postedDays()).toHaveLength(31);
    await runOn('2026-02-09');
    expect(await postedDays()).toHaveLength(40);
  });

  it('stops after maxOccurrences', async () => {
    const { id } = await createRule({ maxOccurrences: 1 });
    await runOn('2026-06-01');

    expect(await postedDays()).toEqual(['2026-01-31']);
    expect((await rules().findOneByOrFail({ id })).status).toBe(RecurringStatus.COMPLETED);
  });

  it('posts on the end date itself and never after it', async () => {
    const { id } = await createRule({ startDate: '2026-01-15', endDate: '2026-03-15' });
    await runOn('2026-06-01');

    expect(await postedDays()).toEqual(['2026-01-15', '2026-02-15', '2026-03-15']);
    expect((await rules().findOneByOrFail({ id })).status).toBe(RecurringStatus.COMPLETED);
  });

  it('does not revive a rule that is already FAILED', async () => {
    const { id } = await createRule();
    await rules().update({ id }, { status: RecurringStatus.FAILED });
    await runOn('2026-06-01');

    expect(await postedDays()).toEqual([]);
    expect((await rules().findOneByOrFail({ id })).status).toBe(RecurringStatus.FAILED);
  });

  it('posts each period once when two runs overlap', async () => {
    const { id } = await createRule();
    await Promise.all([runOn('2026-03-31'), runOn('2026-03-31')]);

    expect(await postedDays()).toEqual(['2026-01-31', '2026-02-28', '2026-03-31']);
    expect((await rules().findOneByOrFail({ id })).runCount).toBe(3);
  });

  it('leaves neither a ledger row nor an advanced rule when posting fails half way', async () => {
    const { id } = await createRule();
    const post = finance.financeService.createTransactionWithManager.bind(finance.financeService);
    jest.spyOn(finance.financeService, 'createTransactionWithManager').mockImplementationOnce(async (manager, data) => {
      await post(manager, data);
      throw new Error('connection lost');
    });

    await runOn('2026-01-31');
    expect(await postedDays()).toEqual([]);
    expect(await rules().findOneByOrFail({ id })).toMatchObject({
      nextRunDate: '2026-01-31',
      runCount: 0,
      failureCount: 1,
      lastError: 'connection lost',
    });

    await runOn('2026-02-01');
    expect(await postedDays()).toEqual(['2026-01-31']);
    expect(await rules().findOneByOrFail({ id })).toMatchObject({ failureCount: 0, lastError: null });
  });

  it('keeps the schedule usable after a rule loaded from the database is edited', async () => {
    const { id } = await createRule();
    const updated = await TenantContextService.run(tenantId, () =>
      service.update(id, { frequency: RecurringFrequency.WEEKLY, startDate: '2026-02-01' }),
    );
    expect(updated.rruleString).toContain('DTSTART:20260201T000000Z');

    await runOn('2026-02-08');
    expect(await postedDays()).toEqual(['2026-02-01', '2026-02-08']);
  });
});
