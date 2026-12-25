import { randomUUID } from 'node:crypto';
import type { DataSource, EntityManager } from 'typeorm';
import { TenantAwareRepository } from '../../../src/common/repositories/tenant-aware.repository';
import { TenantContextService } from '../../../src/common/services/tenant-context.service';
import { PayoutRelayService } from '../../../src/modules/finance/application/payout-relay.service';
import { EmployeeWallet } from '../../../src/modules/finance/domain/entities/employee-wallet.entity';
import { Payout } from '../../../src/modules/finance/domain/entities/payout.entity';
import { Transaction } from '../../../src/modules/finance/domain/entities/transaction.entity';
import { PayoutStatus } from '../../../src/modules/finance/domain/enums/payout-status.enum';
import { TransactionType } from '../../../src/modules/finance/domain/enums/transaction-type.enum';
import { PayoutRepository } from '../../../src/modules/finance/infrastructure/payout.repository';
import type { PaymentGateway, PayoutTriggerResult } from '../../../src/modules/hr/application/payment-gateway.service';
import { HrService } from '../../../src/modules/hr/application/hr.service';
import { PayrollService } from '../../../src/modules/hr/application/payroll.service';
import { PayrollRun } from '../../../src/modules/hr/domain/entities/payroll-run.entity';
import { Profile } from '../../../src/modules/hr/domain/entities/profile.entity';
import { PayrollRunRepository } from '../../../src/modules/hr/infrastructure/payroll-run.repository';
import { ProfileRepository } from '../../../src/modules/hr/infrastructure/profile.repository';
import type { UsersService } from '../../../src/modules/users/application/users.service';
import { User } from '../../../src/modules/users/domain/entities/user.entity';
import { Role } from '../../../src/modules/users/domain/enums/role.enum';
import { createTestDataSource } from '../../utils/create-test-datasource';
import { createFinanceHarness, openLock, seedTenant } from '../../utils/finance-harness';

describe('HR Payroll Workflow Integration', () => {
  let dataSource: DataSource;
  let tenantId: string;
  let payroll: PayrollService;
  let relay: PayoutRelayService;
  let hr: HrService;
  const audit = jest.fn().mockResolvedValue(undefined);
  const triggerPayout = jest.fn<Promise<PayoutTriggerResult>, Parameters<PaymentGateway['triggerPayout']>>();

  const runPayroll = () => TenantContextService.run(tenantId, () => payroll.runPayroll());
  const ledger = () => dataSource.getRepository(Transaction).findBy({ tenantId });

  const hire = async (employee: { baseSalary: number; pendingBalance: number; payableBalance: number }) => {
    const user = await dataSource
      .getRepository(User)
      .save({ email: `${randomUUID()}@test.local`, passwordHash: 'x', role: Role.FIELD_STAFF, tenantId });
    await dataSource.getRepository(Profile).save({
      userId: user.id,
      firstName: 'John',
      lastName: 'Doe',
      baseSalary: employee.baseSalary,
      bankAccount: 'US123456789',
      tenantId,
    });
    await dataSource.getRepository(EmployeeWallet).save({
      userId: user.id,
      pendingBalance: employee.pendingBalance,
      payableBalance: employee.payableBalance,
      tenantId,
    });
    return () => dataSource.getRepository(EmployeeWallet).findOneByOrFail({ userId: user.id, tenantId });
  };

  beforeAll(async () => {
    dataSource = await createTestDataSource().initialize();
    const finance = createFinanceHarness(dataSource);
    relay = new PayoutRelayService(
      new TenantAwareRepository(dataSource.getRepository(Payout)),
      { triggerPayout, checkPayoutStatus: jest.fn().mockResolvedValue({ status: 'NOT_FOUND' }) },
      finance.walletService,
      finance.financeService,
      dataSource,
      openLock,
      finance.tenantsService,
    );
    payroll = new PayrollService(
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
  });

  beforeAll(() => {
    const { walletService } = createFinanceHarness(dataSource);
    const usersService = {
      createWithManager: (manager: EntityManager, user: Partial<User> & { password: string }) =>
        manager.save(User, { email: user.email, role: user.role, tenantId: user.tenantId, passwordHash: 'x' }),
      findOne: (id: string) => dataSource.getRepository(User).findOneBy({ id }),
    };
    hr = new HrService(
      new ProfileRepository(dataSource.getRepository(Profile)),
      walletService,
      { log: audit } as never,
      dataSource,
      usersService as unknown as UsersService,
    );
  });

  afterAll(async () => dataSource?.destroy());

  beforeEach(async () => {
    await dataSource.query('TRUNCATE TABLE "transactions", "payouts", "tenants", "users" CASCADE');
    triggerPayout.mockReset();
    tenantId = await seedTenant(dataSource);
  });

  it('should execute full payroll workflow for employee with pending commissions', async () => {
    const wallet = await hire({ baseSalary: 3000, pendingBalance: 500, payableBalance: 200 });
    triggerPayout.mockResolvedValue({ success: true, transactionReference: 'GATEWAY-REF-123' });

    // 3000 salary + 200 payable commission; the pending 500 is not due yet.
    expect(await runPayroll()).toMatchObject({ totalEmployees: 1, totalPayout: 3200, transactionIds: [] });
    expect(await wallet()).toMatchObject({ payableBalance: 0, pendingBalance: 500 });
    const payout = await dataSource.getRepository(Payout).findOneByOrFail({ tenantId });
    expect(payout).toMatchObject({ status: PayoutStatus.PENDING, amount: 3200, commissionAmount: 200 });
    // Nothing is spent until the bank has paid.
    expect(await ledger()).toEqual([]);

    await relay.processBatch();

    expect(triggerPayout).toHaveBeenCalledWith(expect.objectContaining({ amount: 3200, bankAccount: 'US123456789' }));
    expect(await ledger()).toEqual([
      expect.objectContaining({
        type: TransactionType.PAYROLL,
        amount: 3200,
        payoutId: payout.id,
        idempotencyKey: `payout:${payout.id}`,
      }),
    ]);
  });

  it('pays the salary and bank account entered when hiring, and the ones changed later', async () => {
    const inStudio = <T>(work: () => Promise<T>) => TenantContextService.run(tenantId, work);
    triggerPayout.mockResolvedValue({ success: true, transactionReference: 'REF' });
    const { profileId } = await inStudio(() =>
      hr.createStaff({
        user: { email: `${randomUUID()}@test.local`, password: 'unused' },
        profile: { firstName: 'Sara', lastName: 'Ali', baseSalary: 750, bankAccount: 'IQ-OLD' },
      }),
    );

    await inStudio(() => hr.updateProfile(profileId, { baseSalary: 900.5, bankAccount: 'IQ-NEW' }));
    // Changing something else leaves the salary alone.
    await inStudio(() => hr.updateProfile(profileId, { jobTitle: 'Editor' }));

    expect(await runPayroll()).toMatchObject({ totalEmployees: 1, totalPayout: 900.5 });
    await relay.processBatch();
    expect(triggerPayout).toHaveBeenCalledWith(
      expect.objectContaining({ amount: 900.5, bankAccount: 'IQ-NEW', employeeName: 'Sara Ali' }),
    );
  });

  it('should skip employees with 0 total payout', async () => {
    const wallet = await hire({ baseSalary: 0, pendingBalance: 100, payableBalance: 0 });

    expect(await runPayroll()).toMatchObject({ totalEmployees: 0, totalPayout: 0, transactionIds: [] });
    expect(await dataSource.getRepository(Payout).countBy({ tenantId })).toBe(0);
    expect(await wallet()).toMatchObject({ pendingBalance: 100, payableBalance: 0 });
  });

  it('should handle gateway failure gracefully (mark payout FAILED, skip transaction)', async () => {
    const wallet = await hire({ baseSalary: 1000, pendingBalance: 0, payableBalance: 50 });
    triggerPayout.mockResolvedValue({ success: false, error: 'Insufficient Funds' });

    expect(await runPayroll()).toMatchObject({ totalEmployees: 1, totalPayout: 1050 });
    await relay.processBatch();

    expect((await dataSource.getRepository(Payout).findOneByOrFail({ tenantId })).status).toBe(PayoutStatus.FAILED);
    expect(await ledger()).toEqual([]);
    // The commission is owed again.
    expect((await wallet()).payableBalance).toBe(50);
  });
});
