import { randomUUID } from 'node:crypto';
import type { DataSource } from 'typeorm';
import { TenantContextService } from '../../../src/common/services/tenant-context.service';
import { TenantAwareRepository } from '../../../src/common/repositories/tenant-aware.repository';
import { PayoutRelayService } from '../../../src/modules/finance/application/payout-relay.service';
import { EmployeeWallet } from '../../../src/modules/finance/domain/entities/employee-wallet.entity';
import { Payout } from '../../../src/modules/finance/domain/entities/payout.entity';
import { Transaction } from '../../../src/modules/finance/domain/entities/transaction.entity';
import { Currency } from '../../../src/modules/finance/domain/enums/currency.enum';
import { PayoutStatus } from '../../../src/modules/finance/domain/enums/payout-status.enum';
import { TransactionType } from '../../../src/modules/finance/domain/enums/transaction-type.enum';
import { PayoutRepository } from '../../../src/modules/finance/infrastructure/payout.repository';
import {
  DisabledPaymentGatewayService,
  ManualBankTransferPaymentGateway,
  type PaymentGateway,
} from '../../../src/modules/hr/application/payment-gateway.service';
import { PayrollService } from '../../../src/modules/hr/application/payroll.service';
import { PayrollRun } from '../../../src/modules/hr/domain/entities/payroll-run.entity';
import { Profile } from '../../../src/modules/hr/domain/entities/profile.entity';
import { PayrollRunRepository } from '../../../src/modules/hr/infrastructure/payroll-run.repository';
import { ProfileRepository } from '../../../src/modules/hr/infrastructure/profile.repository';
import { User } from '../../../src/modules/users/domain/entities/user.entity';
import { Role } from '../../../src/modules/users/domain/enums/role.enum';
import { createTestDataSource } from '../../utils/create-test-datasource';
import { createFinanceHarness, openLock, seedLedgerRow, seedTenant } from '../../utils/finance-harness';

describe('Payroll ledger integrity (real database)', () => {
  let dataSource: DataSource;
  let tenantId: string;
  let userId: string;

  const createServices = (gateway: PaymentGateway) => {
    const finance = createFinanceHarness(dataSource);
    const relay = new PayoutRelayService(
      new TenantAwareRepository(dataSource.getRepository(Payout)),
      gateway,
      finance.walletService,
      finance.financeService,
      dataSource,
      openLock,
      finance.tenantsService,
    );
    const payroll = new PayrollService(
      new ProfileRepository(dataSource.getRepository(Profile)),
      new PayrollRunRepository(dataSource.getRepository(PayrollRun)),
      new PayoutRepository(dataSource.getRepository(Payout)),
      finance.walletService,
      {} as never,
      { log: jest.fn().mockResolvedValue(undefined) } as never,
      dataSource,
      finance.tenantsService,
      openLock,
      relay,
      finance.eventBus,
    );
    return { ...finance, relay, payroll };
  };

  const gatewayReturning = (...results: Array<Awaited<ReturnType<PaymentGateway['triggerPayout']>>>) => {
    const triggerPayout = jest.fn<Promise<(typeof results)[number]>, Parameters<PaymentGateway['triggerPayout']>>();
    for (const result of results) triggerPayout.mockResolvedValueOnce(result);
    return { triggerPayout, checkPayoutStatus: jest.fn().mockResolvedValue({ status: 'NOT_FOUND' }) };
  };
  const paid = { success: true, transactionReference: 'BANK-1' };

  const inTenant = <T>(work: () => Promise<T>) => TenantContextService.run(tenantId, work);
  const run = (payroll: PayrollService) => inTenant(() => payroll.runPayroll({ month: 1, year: 2026 } as never));
  const payout = () => dataSource.getRepository(Payout).findOneByOrFail({ tenantId });
  const payrollRows = () => dataSource.getRepository(Transaction).findBy({ tenantId, type: TransactionType.PAYROLL });
  const payrollTotal = async () => (await payrollRows()).reduce((sum, row) => sum + row.amount * row.exchangeRate, 0);
  const wallet = () => dataSource.getRepository(EmployeeWallet).findOneByOrFail({ tenantId, userId });

  beforeAll(async () => {
    dataSource = await createTestDataSource().initialize();
  });
  afterAll(async () => dataSource?.destroy());

  beforeEach(async () => {
    await dataSource.query('TRUNCATE TABLE "transactions", "payouts", "tenants", "users" CASCADE');
    tenantId = await seedTenant(dataSource, { baseCurrency: Currency.IQD });
    userId = (
      await dataSource
        .getRepository(User)
        .save({ email: `${randomUUID()}@test.local`, passwordHash: 'x', role: Role.FIELD_STAFF, tenantId })
    ).id;
    await dataSource.getRepository(Profile).save({
      userId,
      firstName: 'Sara',
      lastName: 'Ali',
      baseSalary: 1000,
      bankAccount: 'IQ-1',
      department: 'Editing',
      tenantId,
    });
    await dataSource.getRepository(EmployeeWallet).save({ userId, pendingBalance: 0, payableBalance: 200, tenantId });
  });

  /** What the old code left behind: a payout plus the PAYROLL row it posted when payroll ran. */
  const seedOldPayout = async (status: PayoutStatus) => {
    await dataSource
      .getRepository(EmployeeWallet)
      .update({ userId, tenantId }, { payableBalance: status === PayoutStatus.FAILED ? 200 : 0 });
    const old = await dataSource.getRepository(Payout).save({
      tenantId,
      idempotencyKey: `payroll:${tenantId}:${(await dataSource.getRepository(Profile).findOneByOrFail({ tenantId })).id}:2026-01`,
      amount: 1200,
      commissionAmount: 200,
      payoutDate: new Date('2026-01-28T00:00:00Z'),
      status,
      currency: Currency.USD,
      metadata: { userId, employeeName: 'Sara Ali', bankAccount: 'IQ-1', referenceId: 'old-ref' },
    });
    await seedLedgerRow(dataSource, tenantId, {
      type: TransactionType.PAYROLL,
      amount: 1200,
      transactionDate: '2026-01-28T00:00:00Z',
      currency: Currency.USD,
      payoutId: old.id,
    });
  };

  it('posts the payroll expense once, when the payout completes, in the base currency', async () => {
    const { payroll, relay } = createServices(gatewayReturning(paid));

    await expect(run(payroll)).resolves.toMatchObject({ totalEmployees: 1, totalPayout: 1200, transactionIds: [] });
    expect(await payrollRows()).toHaveLength(0);
    expect(await payout()).toMatchObject({ status: PayoutStatus.PENDING, currency: Currency.IQD, amount: 1200 });

    await relay.processBatch();
    await relay.processBatch();

    expect((await payout()).status).toBe(PayoutStatus.COMPLETED);
    const rows = await payrollRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      amount: 1200,
      currency: Currency.IQD,
      exchangeRate: 1,
      department: 'Editing',
      idempotencyKey: `payout:${(await payout()).id}`,
    });
  });

  it('does not post again for a payout the old code already posted', async () => {
    await seedOldPayout(PayoutStatus.PENDING);
    await createServices(gatewayReturning(paid)).relay.processBatch();

    expect((await payout()).status).toBe(PayoutStatus.COMPLETED);
    expect(await payrollRows()).toHaveLength(1);
  });

  it('reverses an old posting when its payout fails', async () => {
    await seedOldPayout(PayoutStatus.PENDING);
    await createServices(gatewayReturning({ success: false, error: 'REJECTED' })).relay.processBatch();

    expect((await payout()).status).toBe(PayoutStatus.FAILED);
    expect((await wallet()).payableBalance).toBe(200);
    expect(await payrollTotal()).toBe(0);
  });

  it('retries a failed payout on the same row with recomputed amounts', async () => {
    const { payroll, relay } = createServices(gatewayReturning({ success: false, error: 'REJECTED' }, paid));
    await run(payroll);
    const first = await payout();
    await relay.processBatch();
    expect((await payout()).status).toBe(PayoutStatus.FAILED);
    expect((await wallet()).payableBalance).toBe(200);
    expect(await payrollRows()).toHaveLength(0);

    await dataSource.getRepository(Profile).update({ tenantId }, { baseSalary: 1500 });
    await expect(run(payroll)).resolves.toMatchObject({ totalEmployees: 1, totalPayout: 1700 });
    expect(await payout()).toMatchObject({ id: first.id, status: PayoutStatus.PENDING, amount: 1700 });
    expect((await wallet()).payableBalance).toBe(0);

    await relay.processBatch();
    expect(await payrollTotal()).toBe(1700);
    await expect(run(payroll)).resolves.toMatchObject({ totalEmployees: 0, totalPayout: 0 });
  });

  it('leaves exactly what was paid when a failed payout from the old code is retried', async () => {
    await seedOldPayout(PayoutStatus.FAILED);
    await dataSource.getRepository(Profile).update({ tenantId }, { baseSalary: 1500 });
    const { payroll, relay } = createServices(gatewayReturning(paid));

    await run(payroll);
    expect(await payrollTotal()).toBe(0);
    await relay.processBatch();

    expect(await payrollTotal()).toBe(1700);
  });

  it('queues a failed payout only once when payroll is run twice at the same time', async () => {
    await seedOldPayout(PayoutStatus.FAILED);
    const { payroll } = createServices(gatewayReturning());

    const results = await Promise.all([run(payroll), run(payroll)]);

    expect(results.reduce((sum, result) => sum + result.totalPayout, 0)).toBe(1200);
    expect(await payout()).toMatchObject({ amount: 1200, commissionAmount: 200 });
  });

  it('leaves payouts pending while the gateway is disabled', async () => {
    await run(createServices(gatewayReturning()).payroll);
    await createServices(new DisabledPaymentGatewayService()).relay.processBatch();

    expect((await payout()).status).toBe(PayoutStatus.PENDING);
    expect(await payrollRows()).toHaveLength(0);
  });

  it('refuses to run payroll while the gateway is disabled, leaving the wallet alone', async () => {
    const previous = process.env.PAYOUT_GATEWAY;
    process.env.PAYOUT_GATEWAY = 'disabled';
    try {
      await expect(run(createServices(gatewayReturning()).payroll)).rejects.toThrow('hr.payout_gateway_disabled');
    } finally {
      if (previous === undefined) delete process.env.PAYOUT_GATEWAY;
      else process.env.PAYOUT_GATEWAY = previous;
    }
    expect(await dataSource.getRepository(Payout).countBy({ tenantId })).toBe(0);
    expect((await wallet()).payableBalance).toBe(200);
  });

  it('sends a payout once when two relays run at the same time', async () => {
    const gateway = gatewayReturning(paid, paid);
    const { payroll } = createServices(gateway);
    await run(payroll);

    await Promise.all([createServices(gateway).relay.processBatch(), createServices(gateway).relay.processBatch()]);

    expect(gateway.triggerPayout).toHaveBeenCalledTimes(1);
    expect(await payrollRows()).toHaveLength(1);
  });

  it('lets only one of two simultaneous bank confirmations through', async () => {
    const { payroll, relay } = createServices(new ManualBankTransferPaymentGateway());
    await run(payroll);
    await relay.processBatch();
    const { id, status } = await payout();
    expect(status).toBe(PayoutStatus.AWAITING_TRANSFER);
    expect(await payrollRows()).toHaveLength(0);

    const results = await Promise.allSettled([
      inTenant(() => relay.confirmManualBankTransfer(id, 'REF-A')),
      inTenant(() => relay.confirmManualBankTransfer(id, 'REF-B')),
    ]);

    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect((await payout()).status).toBe(PayoutStatus.COMPLETED);
    expect(await payrollTotal()).toBe(1200);
  });

  it.each([
    ['COMPLETED', PayoutStatus.COMPLETED, 1200],
    ['FAILED', PayoutStatus.FAILED, 0],
    ['PENDING', PayoutStatus.PROCESSING, 0],
  ] as const)('settles an interrupted payout the gateway reports as %s', async (reported, expected, posted) => {
    const gateway = gatewayReturning();
    gateway.checkPayoutStatus.mockResolvedValue({ status: reported, transactionReference: 'BANK-1' });
    const { payroll, relay } = createServices(gateway);
    await run(payroll);
    await dataSource.query(
      `UPDATE payouts SET status = 'PROCESSING', updated_at = now() - interval '1 hour' WHERE tenant_id = $1`,
      [tenantId],
    );

    await relay.processBatch();

    expect(gateway.triggerPayout).not.toHaveBeenCalled();
    expect((await payout()).status).toBe(expected);
    expect(await payrollTotal()).toBe(posted);
  });
});
