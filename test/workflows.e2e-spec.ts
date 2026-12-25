import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { BookingStatus } from '../src/modules/bookings/domain/enums/booking-status.enum';
import { DashboardGateway } from '../src/modules/dashboard/api/dashboard.gateway';
import type { Transaction } from '../src/modules/finance/domain/entities/transaction.entity';
import { Payout } from '../src/modules/finance/domain/entities/payout.entity';
import { PayoutStatus } from '../src/modules/finance/domain/enums/payout-status.enum';
import { TransactionType } from '../src/modules/finance/domain/enums/transaction-type.enum';
import { PayoutRelayService } from '../src/modules/finance/application/payout-relay.service';
import { WalletService } from '../src/modules/finance/application/wallet.service';
import { Task } from '../src/modules/tasks/domain/entities/task.entity';
import { TaskStatus } from '../src/modules/tasks/domain/enums/task-status.enum';
import { Profile } from '../src/modules/hr/domain/entities/profile.entity';
import { PAYMENT_GATEWAY } from '../src/modules/hr/application/payment-gateway.service';
import { createE2eApp } from './utils/create-e2e-app';
import { unwrapListData } from './utils/e2e-response';
import { seedTestDatabase } from './utils/seed-data';

const mockDashboardGateway = {
  broadcastMetricsUpdate: jest.fn(),
};

describe('Workflow Integration Tests (E2E)', () => {
  /** From the seeded processing type and staff profile. */
  const COMMISSION = 100;
  const STAFF_SALARY = 2000;

  let app: INestApplication;
  let _dataSource: DataSource;
  let adminToken: string;
  let staffToken: string;
  let staffUserId: string;
  let tenantHost: string;
  let walletService: WalletService;
  let seededPackageId: string;
  let seededProcessingTypeId: string;

  beforeAll(async () => {
    // Get passwords from environment variables (after dotenv has loaded)
    const adminPassword = process.env.SEED_ADMIN_PASSWORD;
    const staffPassword = process.env.SEED_STAFF_PASSWORD;

    // Validate required environment variables
    if (!adminPassword || !staffPassword) {
      throw new Error('Missing required environment variables: SEED_ADMIN_PASSWORD and/or SEED_STAFF_PASSWORD');
    }

    app = await createE2eApp((builder) =>
      builder
        .overrideProvider(DashboardGateway)
        .useValue(mockDashboardGateway)
        // The mock bank refuses 5% of transfers at random.
        .overrideProvider(PAYMENT_GATEWAY)
        .useValue({ triggerPayout: jest.fn().mockResolvedValue({ success: true, transactionReference: 'BANK-1' }) }),
    );

    _dataSource = app.get(DataSource);
    walletService = app.get(WalletService);

    // Seed Test DB and Get Tenant ID and Client
    const seedData = await seedTestDatabase(_dataSource);
    const { tenantId, client } = seedData;
    tenantHost = `${seedData.tenantId}.example.com`;
    globalThis.testTenantId = tenantId;
    (globalThis as unknown as { testClientId: string }).testClientId = client.id;
    seededPackageId = seedData.pkg.id;
    seededProcessingTypeId = seedData.processingType.id;

    // Payouts need a bank account.
    await _dataSource.getRepository(Profile).update({ userId: seedData.staff.id }, { bankAccount: 'IQ-1' });

    // Login as admin (seeded user)
    const adminLoginRes = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .set('Host', tenantHost)
      .send({ email: seedData.admin.email, password: adminPassword });
    adminToken = adminLoginRes.body.data.accessToken;

    // Login as staff (seeded user)
    const staffLoginRes = await request(app.getHttpServer()).post('/api/v1/auth/login').set('Host', tenantHost).send({
      email: seedData.staff.email,
      password: staffPassword,
    });
    staffToken = staffLoginRes.body.data.accessToken;

    staffUserId = seedData.staff.id;
  });

  afterAll(async () => {
    await app.close();
  });

  // ============ BOOKING CONFIRMATION WORKFLOW ============
  describe('Booking Confirmation Workflow', () => {
    let bookingId: string;

    it('should create a new booking in DRAFT status', async () => {
      const eventDate = new Date();
      eventDate.setDate(eventDate.getDate() + 7);

      const res = await request(app.getHttpServer())
        .post('/api/v1/bookings')
        .set('Host', tenantHost)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          clientId: (globalThis as unknown as { testClientId: string }).testClientId,
          eventDate: eventDate.toISOString(),
          packageId: seededPackageId,
          processingTypeIds: [seededProcessingTypeId],
          depositPercentage: 50,
          notes: 'E2E workflow test booking',
          startTime: '10:00',
        });

      expect(res.status).toBe(201);
      expect(res.body.data.status).toBe(BookingStatus.DRAFT);
      bookingId = res.body.data.id;
    });

    it('should confirm booking and create tasks', async () => {
      const res = await request(app.getHttpServer())
        .patch(`/api/v1/bookings/${bookingId}/confirm`)
        .set('Host', tenantHost)
        .set('Authorization', `Bearer ${adminToken}`);

      expect(res.status).toBe(200);
      expect(res.body.data.booking.status).toBe(BookingStatus.CONFIRMED);
      expect(res.body.data.tasksCreated).toBe(1);
    });

    it('should have created tasks for the booking', async () => {
      const res = await request(app.getHttpServer())
        .get('/api/v1/tasks')
        .set('Host', tenantHost)
        .set('Authorization', `Bearer ${adminToken}`);
      const tasks = unwrapListData<Task>(res.body);
      const bookingTasks = tasks.filter((t) => t.bookingId === bookingId);
      expect(bookingTasks).toHaveLength(1);
      expect(bookingTasks[0]!.status).toBe(TaskStatus.PENDING);
    });

    it('should have created income transaction for the booking', async () => {
      const res = await request(app.getHttpServer())
        .get('/api/v1/transactions')
        .set('Host', tenantHost)
        .set('Authorization', `Bearer ${adminToken}`);
      expect(res.status).toBe(200);
      const transactions = unwrapListData<Transaction>(res.body);
      const income = transactions.filter((t) => t.bookingId === bookingId && t.type === TransactionType.INCOME);
      // One row for the 50% deposit of the 2000 package.
      expect(income.map(({ amount }) => Number(amount))).toEqual([1000]);
    });
  });

  // ============ TASK COMPLETION WITH COMMISSION ============
  describe('Task Completion with Commission Flow', () => {
    let taskId: string;

    beforeAll(async () => {
      // Get first pending task and assign to staff
      const tasksRes = await request(app.getHttpServer())
        .get('/api/v1/tasks')
        .set('Host', tenantHost)
        .set('Authorization', `Bearer ${adminToken}`);
      const tasks = unwrapListData<Task>(tasksRes.body);
      const pendingTask = tasks.find((t) => t.status === TaskStatus.PENDING);
      if (!pendingTask) throw new Error('The confirmed booking left no pending task');
      taskId = pendingTask.id;

      await request(app.getHttpServer())
        .patch(`/api/v1/tasks/${taskId}/assign`)
        .set('Host', tenantHost)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ userId: staffUserId })
        .expect(200);
    });

    it('should start task and change status to IN_PROGRESS', async () => {
      const res = await request(app.getHttpServer())
        .patch(`/api/v1/tasks/${taskId}/start`)
        .set('Host', tenantHost)
        .set('Authorization', `Bearer ${adminToken}`);
      expect(res.status).toBe(200);
      expect(res.body.data.status).toBe(TaskStatus.IN_PROGRESS);
    });

    it('should complete task and add to payable wallet', async () => {
      mockDashboardGateway.broadcastMetricsUpdate.mockClear();

      const res = await request(app.getHttpServer())
        .patch(`/api/v1/tasks/${taskId}/complete`)
        .set('Host', tenantHost)
        .set('Authorization', `Bearer ${adminToken}`);

      expect(res.status).toBe(200);
      expect(res.body.data.walletUpdated).toBe(true);
      expect(res.body.data.commissionAccrued).toBe(COMMISSION);

      expect(mockDashboardGateway.broadcastMetricsUpdate).toHaveBeenCalledWith(
        globalThis.testTenantId,
        'REVENUE',
        expect.objectContaining({
          userId: staffUserId,
          balanceType: 'paid',
          reason: 'Commission moved to payable',
        }),
      );
    });

    it('should have updated wallet payable balance', async () => {
      const res = await request(app.getHttpServer())
        .get(`/api/v1/wallets/user/${staffUserId}`)
        .set('Host', tenantHost)
        .set('Authorization', `Bearer ${adminToken}`);
      expect(res.status).toBe(200);
      expect(Number(res.body.data.payableBalance)).toBe(COMMISSION);
      expect(Number(res.body.data.pendingBalance)).toBe(0);
    });

    it('should rollback task completion when wallet payable movement fails', async () => {
      const eventDate = new Date();
      eventDate.setDate(eventDate.getDate() + 14);
      const bookingRes = await request(app.getHttpServer())
        .post('/api/v1/bookings')
        .set('Host', tenantHost)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          clientId: (globalThis as unknown as { testClientId: string }).testClientId,
          eventDate: eventDate.toISOString(),
          packageId: seededPackageId,
          processingTypeIds: [seededProcessingTypeId],
          notes: 'Rollback invariant booking',
          startTime: '14:00',
        })
        .expect(201);
      const bookingId = bookingRes.body.data.id as string;
      await request(app.getHttpServer())
        .patch(`/api/v1/bookings/${bookingId}/confirm`)
        .set('Host', tenantHost)
        .set('Authorization', `Bearer ${adminToken}`)
        .expect(200);
      const rollbackTask = await _dataSource
        .getRepository(Task)
        .findOneByOrFail({ bookingId, tenantId: globalThis.testTenantId });
      await request(app.getHttpServer())
        .patch(`/api/v1/tasks/${rollbackTask.id}/assign`)
        .set('Host', tenantHost)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ userId: staffUserId })
        .expect(200);

      await request(app.getHttpServer())
        .patch(`/api/v1/tasks/${rollbackTask.id}/start`)
        .set('Host', tenantHost)
        .set('Authorization', `Bearer ${adminToken}`)
        .expect(200);

      const walletBeforeRes = await request(app.getHttpServer())
        .get(`/api/v1/wallets/user/${staffUserId}`)
        .set('Host', tenantHost)
        .set('Authorization', `Bearer ${adminToken}`)
        .expect(200);

      const pendingBefore = Number.parseFloat(walletBeforeRes.body.data.pendingBalance);
      const payableBefore = Number.parseFloat(walletBeforeRes.body.data.payableBalance);
      expect(pendingBefore).toBe(COMMISSION);

      const moveToPayableSpy = jest
        .spyOn(walletService, 'moveToPayable')
        .mockRejectedValueOnce(new Error('Simulated moveToPayable failure'));

      try {
        const completeRes = await request(app.getHttpServer())
          .patch(`/api/v1/tasks/${rollbackTask.id}/complete`)
          .set('Host', tenantHost)
          .set('Authorization', `Bearer ${adminToken}`);

        expect(completeRes.status).toBeGreaterThanOrEqual(400);
        expect(moveToPayableSpy).toHaveBeenCalledTimes(1);

        const persistedTask = await _dataSource.getRepository(Task).findOne({ where: { id: rollbackTask.id } });
        expect(persistedTask?.status).toBe(TaskStatus.IN_PROGRESS);

        const walletAfterRes = await request(app.getHttpServer())
          .get(`/api/v1/wallets/user/${staffUserId}`)
          .set('Host', tenantHost)
          .set('Authorization', `Bearer ${adminToken}`)
          .expect(200);

        expect(Number.parseFloat(walletAfterRes.body.data.pendingBalance)).toBeCloseTo(pendingBefore, 2);
        expect(Number.parseFloat(walletAfterRes.body.data.payableBalance)).toBeCloseTo(payableBefore, 2);
      } finally {
        moveToPayableSpy.mockRestore();
      }
    });
  });

  // ============ PAYROLL RUN WORKFLOW ============
  describe('Payroll Run Workflow', () => {
    const payrollRows = async () => {
      const res = await request(app.getHttpServer())
        .get('/api/v1/transactions?type=PAYROLL')
        .set('Host', tenantHost)
        .set('Authorization', `Bearer ${adminToken}`)
        .expect(200);
      return unwrapListData<Transaction>(res.body);
    };

    it('should run payroll and queue the payouts without posting an expense yet', async () => {
      const res = await request(app.getHttpServer())
        .post('/api/v1/hr/payroll/run')
        .set('Host', tenantHost)
        .set('Authorization', `Bearer ${adminToken}`);
      expect(res.status).toBe(201);
      expect(res.body.data).toMatchObject({ totalPayout: STAFF_SALARY + COMMISSION, transactionIds: [] });
      expect(await payrollRows()).toEqual([]);
    });

    it('should have reset payable balances after payroll', async () => {
      const res = await request(app.getHttpServer())
        .get(`/api/v1/wallets/user/${staffUserId}`)
        .set('Host', tenantHost)
        .set('Authorization', `Bearer ${adminToken}`);
      expect(res.status).toBe(200);
      expect(Number.parseFloat(res.body.data.payableBalance)).toBe(0);
    });

    it('should have created payroll transactions once the payout completes', async () => {
      const payouts = _dataSource.getRepository(Payout);
      const queued = await payouts.findOneByOrFail({ tenantId: globalThis.testTenantId });

      await app.get(PayoutRelayService).processBatch();
      await app.get(PayoutRelayService).processBatch();

      expect((await payouts.findOneByOrFail({ id: queued.id })).status).toBe(PayoutStatus.COMPLETED);
      const rows = await payrollRows();
      expect(rows.map(({ amount }) => Number(amount))).toEqual([STAFF_SALARY + COMMISSION]);
    });
  });

  // ============ ACCESS CONTROL TESTS ============
  describe('Access Control', () => {
    it('should deny staff access to payroll run', async () => {
      await request(app.getHttpServer())
        .post('/api/v1/hr/payroll/run')
        .set('Host', tenantHost)
        .set('Authorization', `Bearer ${staffToken}`)
        .expect(403);
    });

    it('should deny unauthenticated access to bookings', async () => {
      await request(app.getHttpServer()).get('/api/v1/bookings').set('Host', tenantHost).expect(401);
    });
  });
});
