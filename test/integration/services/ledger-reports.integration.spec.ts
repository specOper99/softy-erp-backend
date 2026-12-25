import { randomUUID } from 'node:crypto';
import type { I18nService } from 'nestjs-i18n';
import type { DataSource } from 'typeorm';
import type { OutboxEventEnvelope } from '../../../src/common/events/outbox-envelope';
import { ConsumerInboxService } from '../../../src/common/services/consumer-inbox.service';
import { TenantContextService } from '../../../src/common/services/tenant-context.service';
import { AnalyticsService } from '../../../src/modules/analytics/application/analytics.service';
import { DailyMetrics } from '../../../src/modules/analytics/domain/entities/daily-metrics.entity';
import { OutboxFinancialConsumer } from '../../../src/modules/analytics/infrastructure/outbox-financial.consumer';
import { Booking } from '../../../src/modules/bookings/domain/entities/booking.entity';
import { BookingStatus } from '../../../src/modules/bookings/domain/enums/booking-status.enum';
import { ServicePackage } from '../../../src/modules/catalog/domain/entities/service-package.entity';
import { ReportPeriod } from '../../../src/modules/dashboard/api/dto/dashboard.dto';
import { Client } from '../../../src/modules/clients/domain/entities/client.entity';
import { DashboardService } from '../../../src/modules/dashboard/application/dashboard.service';
import { InvoiceService } from '../../../src/modules/finance/application/invoice.service';
import { DepartmentBudget } from '../../../src/modules/finance/domain/entities/department-budget.entity';
import { Invoice } from '../../../src/modules/finance/domain/entities/invoice.entity';
import { PurchaseInvoice } from '../../../src/modules/finance/domain/entities/purchase-invoice.entity';
import { Vendor } from '../../../src/modules/finance/domain/entities/vendor.entity';
import { Currency } from '../../../src/modules/finance/domain/enums/currency.enum';
import { TransactionType } from '../../../src/modules/finance/domain/enums/transaction-type.enum';
import { InvoiceRepository } from '../../../src/modules/finance/infrastructure/invoice.repository';
import { Profile } from '../../../src/modules/hr/domain/entities/profile.entity';
import { ProfileRepository } from '../../../src/modules/hr/infrastructure/profile.repository';
import { Notification } from '../../../src/modules/notifications/domain/entities/notification.entity';
import { NotificationRepository } from '../../../src/modules/notifications/infrastructure/notification.repository';
import { Task } from '../../../src/modules/tasks/domain/entities/task.entity';
import { TaskRepository } from '../../../src/modules/tasks/infrastructure/task.repository';
import { readPdfText } from '../../helpers/pdf-reader';
import { createRealI18n } from '../../helpers/real-i18n';
import { createTestDataSource } from '../../utils/create-test-datasource';
import { createFinanceHarness, seedBooking, seedLedgerRow, seedTenant } from '../../utils/finance-harness';

const JANUARY = { startDate: '2026-01-01', endDate: '2026-01-31' };

describe('Ledger reports (real database)', () => {
  let dataSource: DataSource;
  let tenantId: string;
  let finance: ReturnType<typeof createFinanceHarness>;
  let dashboard: DashboardService;
  let analytics: AnalyticsService;
  let i18n: I18nService;

  const inTenant = <T>(work: () => Promise<T>) => TenantContextService.run(tenantId, work);
  const post = (
    type: TransactionType,
    amount: number,
    transactionDate: string,
    extra: Parameters<typeof seedLedgerRow>[2] | object = {},
  ) => seedLedgerRow(dataSource, tenantId, { ...extra, type, amount, transactionDate });

  beforeAll(async () => {
    dataSource = await createTestDataSource().initialize();
    i18n = await createRealI18n();
  });
  afterAll(async () => dataSource?.destroy());

  beforeEach(async () => {
    await dataSource.query(
      'TRUNCATE TABLE "transactions", "invoices", "bookings", "service_packages", "clients", "purchase_invoices", "vendors", "department_budgets", "daily_metrics", "consumer_inbox", "tenants" CASCADE',
    );
    tenantId = await seedTenant(dataSource, { timezone: 'Asia/Baghdad', baseCurrency: Currency.IQD });
    finance = createFinanceHarness(dataSource);
    dashboard = new DashboardService(
      finance.transactionRepository,
      new TaskRepository(dataSource.getRepository(Task)),
      finance.bookingRepository,
      new ProfileRepository(dataSource.getRepository(Profile)),
      {} as never,
      finance.cache,
      new NotificationRepository(dataSource.getRepository(Notification)),
      finance.tenantsService,
    );
    analytics = new AnalyticsService(finance.bookingRepository, finance.cache, finance.tenantsService);
  });

  describe('one rule for income, refunds and net', () => {
    it('gives the same net in every report, in the base currency', async () => {
      const booking = await seedBooking(dataSource, tenantId);
      const linked = { bookingId: booking.id };
      await post(TransactionType.INCOME, 1000, '2026-01-10T09:00:00Z', linked);
      await post(TransactionType.REFUND, 300, '2026-01-12T09:00:00Z', linked);
      await post(TransactionType.EXPENSE, 0.1, '2026-01-13T09:00:00Z', {
        ...linked,
        currency: Currency.USD,
        exchangeRate: 1000,
      });

      await inTenant(async () => {
        const { reportService, financeService } = finance;
        const custom = { period: ReportPeriod.CUSTOM, ...JANUARY };

        await expect(reportService.getProfitAndLoss(JANUARY)).resolves.toEqual([
          { period: '2026-01', income: 700, refunds: 300, expenses: 100, payroll: 0, net: 600 },
        ]);
        await expect(financeService.getTransactionSummary()).resolves.toEqual({
          totalIncome: 700,
          totalRefunds: 300,
          totalExpenses: 100,
          totalPayroll: 0,
          netBalance: 600,
          currency: Currency.IQD,
        });
        const statement = await reportService.getClientStatement({ clientId: booking.clientId, ...JANUARY });
        expect(statement).toMatchObject({
          currency: Currency.IQD,
          totals: { income: 700, refunds: 300, expense: 100, payroll: 0, net: 600 },
        });
        await expect(reportService.getPackageProfitability(JANUARY)).resolves.toEqual([
          { packageId: booking.packageId, revenue: 700, commissions: 0, expenses: 100, netProfit: 600 },
        ]);
        await expect(dashboard.getRevenueStats(custom)).resolves.toMatchObject({
          totalRevenue: 700,
          totalRefunds: 300,
          totalExpenses: 100,
          netProfit: 600,
          revenueByMonth: [{ month: '2026-01', revenue: 700, payouts: 0, net: 700 }],
        });
        await expect(dashboard.getKpiSummary(custom)).resolves.toMatchObject({ totalRevenue: 700 });
        await expect(dashboard.getStudioKpis()).resolves.toMatchObject({ totalRevenue: 700, monthlyRevenue: 0 });
      });
    });

    it('nets a voided payment to zero everywhere', async () => {
      const payment = await post(TransactionType.INCOME, 500, new Date().toISOString());
      await inTenant(async () => {
        await finance.financeService.voidTransaction(payment.id);
        await expect(finance.financeService.getTransactionSummary()).resolves.toMatchObject({ totalIncome: 0 });
        await expect(dashboard.getKpiSummary()).resolves.toMatchObject({ totalRevenue: 0 });
      });
    });

    it('counts only this month in monthlyRevenue', async () => {
      await post(TransactionType.INCOME, 900, '2020-01-10T09:00:00Z');
      await post(TransactionType.INCOME, 80, new Date().toISOString());
      await post(TransactionType.REFUND, 30, new Date().toISOString());
      await expect(inTenant(() => dashboard.getStudioKpis())).resolves.toMatchObject({
        totalRevenue: 950,
        monthlyRevenue: 50,
      });
    });
  });

  it('does not multiply package profitability by the size of the ledger', async () => {
    const booking = await seedBooking(dataSource, tenantId);
    await post(TransactionType.INCOME, 1000, '2026-01-15T09:00:00Z', { bookingId: booking.id });
    for (let i = 0; i < 5; i++) await post(TransactionType.EXPENSE, 1, '2026-01-15T09:00:00Z');

    const [row] = await inTenant(() => finance.reportService.getPackageProfitability(JANUARY));
    expect(row).toMatchObject({ revenue: 1000, expenses: 0, netProfit: 1000 });
  });

  it('counts a deposit paid before the period of the event in package profitability', async () => {
    const booking = await seedBooking(dataSource, tenantId);
    await post(TransactionType.INCOME, 300, '2025-12-01T09:00:00Z', { bookingId: booking.id });
    await post(TransactionType.INCOME, 700, '2026-02-02T09:00:00Z', { bookingId: booking.id });

    const [row] = await inTenant(() => finance.reportService.getPackageProfitability(JANUARY));
    expect(row).toMatchObject({ revenue: 1000, netProfit: 1000 });
  });

  describe('date ranges in the tenant timezone (Baghdad is UTC+3)', () => {
    beforeEach(async () => {
      await post(TransactionType.INCOME, 1, '2025-12-31T20:59:59Z'); // Dec 31, 23:59:59 in Baghdad
      await post(TransactionType.INCOME, 10, '2025-12-31T21:00:00Z'); // Jan 1, 00:00
      await post(TransactionType.INCOME, 100, '2026-01-31T20:59:59Z'); // Jan 31, 23:59:59
      await post(TransactionType.INCOME, 1000, '2026-01-31T21:00:00Z'); // Feb 1, 00:00
    });

    it('covers the whole first and last day', async () => {
      await inTenant(async () => {
        const pnl = await finance.reportService.getProfitAndLoss(JANUARY);
        expect(pnl).toMatchObject([{ period: '2026-01', income: 110 }]);
        const rows = await finance.financeService.findAllTransactions({
          ...JANUARY,
          getSkip: () => 0,
          getTake: () => 20,
        } as never);
        expect(rows.map((row) => row.amount)).toEqual([100, 10]);
      });
    });

    it('groups by the tenant month', async () => {
      const pnl = await inTenant(() =>
        finance.reportService.getProfitAndLoss({ startDate: '2025-12-01', endDate: '2026-02-28' }),
      );
      expect(pnl.map(({ period, income }) => [period, income])).toEqual([
        ['2025-12', 1],
        ['2026-01', 110],
        ['2026-02', 1000],
      ]);
    });

    it('includes events on the last day in the tax and revenue-by-package reports', async () => {
      await seedBooking(dataSource, tenantId, { eventDate: new Date('2026-01-31T18:00:00Z'), taxAmount: 50 });
      await inTenant(async () => {
        await expect(analytics.getTaxReport(JANUARY.startDate, JANUARY.endDate)).resolves.toMatchObject({
          totalTax: 50,
        });
        await expect(analytics.getRevenueByPackage(JANUARY)).resolves.toMatchObject([{ totalRevenue: 1000 }]);
      });
    });

    it('charges each budget for its own days only', async () => {
      const budgets = dataSource.getRepository(DepartmentBudget);
      const budget = { period: '2026-01', budgetAmount: 1000, startDate: '2026-01-01', tenantId };
      await budgets.save([
        { ...budget, department: 'Studio', endDate: '2026-01-15' },
        { ...budget, department: 'Editing', endDate: '2026-01-31' },
      ] as never);
      for (const department of ['Studio', 'Editing']) {
        await post(TransactionType.EXPENSE, 10, '2026-01-15T20:00:00Z', { department }); // Jan 15, 23:00
        await post(TransactionType.EXPENSE, 5, '2026-01-31T20:00:00Z', { department }); // Jan 31, 23:00
        await post(TransactionType.EXPENSE, 99, '2026-01-31T21:30:00Z', { department }); // Feb 1
      }

      const report = await inTenant(() => finance.reportService.getBudgetReport('2026-01'));
      expect(report.map(({ department, actualSpent, variance }) => [department, actualSpent, variance])).toEqual([
        ['Editing', 15, 985],
        ['Studio', 10, 990],
      ]);
    });
  });

  it('leaves a voided purchase invoice out of the vendor statement', async () => {
    const vendor = await dataSource.getRepository(Vendor).save({ name: 'Paper Co', tenantId });
    const add = async (amount: number) => {
      const expense = await post(TransactionType.EXPENSE, amount, '2026-01-31T10:00:00Z');
      await dataSource.getRepository(PurchaseInvoice).save({
        vendorId: vendor.id,
        invoiceNumber: randomUUID(),
        invoiceDate: new Date('2026-01-31T10:00:00Z'),
        totalAmount: amount,
        transactionId: expense.id,
        tenantId,
      });
      return expense;
    };
    await add(40);
    const mistake = await add(60);

    await inTenant(async () => {
      await finance.financeService.voidTransaction(mistake.id);
      const statement = await finance.reportService.getVendorStatement({ vendorId: vendor.id, ...JANUARY });
      expect(statement.totals.expense).toBe(40);
      expect(statement.lines).toHaveLength(1);
    });
  });

  it('leaves draft and cancelled bookings out of package stats', async () => {
    const confirmed = await seedBooking(dataSource, tenantId);
    for (const status of [BookingStatus.DRAFT, BookingStatus.CANCELLED]) {
      await seedBooking(dataSource, tenantId, { status, packageId: confirmed.packageId });
    }
    const { name } = await dataSource.getRepository(ServicePackage).findOneByOrFail({ id: confirmed.packageId });
    await expect(inTenant(() => dashboard.getPackageStats())).resolves.toEqual([
      { packageName: name, bookingCount: 1, totalRevenue: 1000 },
    ]);
    await expect(inTenant(() => dashboard.getKpiSummary())).resolves.toMatchObject({
      totalBookings: 1,
      averageBookingValue: 1000,
    });
  });

  it('shows a new transaction on cached dashboards straight away', async () => {
    await inTenant(async () => {
      await expect(dashboard.getKpiSummary()).resolves.toMatchObject({ totalRevenue: 0 });
      await expect(dashboard.getStudioKpis()).resolves.toMatchObject({ totalRevenue: 0 });
      await new Promise((resolve) => setTimeout(resolve, 5)); // the cache version is a millisecond timestamp
      await finance.financeService.createTransaction({
        type: TransactionType.INCOME,
        amount: 250,
        category: 'Other',
        transactionDate: new Date().toISOString(),
      });
      await expect(dashboard.getKpiSummary()).resolves.toMatchObject({ totalRevenue: 250 });
      await expect(dashboard.getStudioKpis()).resolves.toMatchObject({ totalRevenue: 250 });
    });
  });

  it('leaves amountPaid alone when a booking expense is voided', async () => {
    const booking = await seedBooking(dataSource, tenantId, { amountPaid: 600 });
    const expense = await inTenant(() =>
      finance.financeService.createTransaction({
        type: TransactionType.EXPENSE,
        amount: 100,
        category: 'Props',
        bookingId: booking.id,
        transactionDate: '2026-01-15',
      }),
    );
    await inTenant(() => finance.financeService.voidTransaction(expense.id));
    expect((await dataSource.getRepository(Booking).findOneByOrFail({ id: booking.id })).amountPaid).toBe(600);
  });

  describe('payment metrics consumer', () => {
    const envelope = (amount: number): OutboxEventEnvelope =>
      ({
        eventId: randomUUID(),
        eventType: 'PaymentRecordedEvent',
        tenantId,
        occurredAt: '2026-01-10T09:00:00.000Z',
        payload: { amount },
      }) as unknown as OutboxEventEnvelope;
    const revenue = async () =>
      Number((await dataSource.getRepository(DailyMetrics).findOneBy({ tenantId }))?.totalRevenue ?? 0);

    it('adds each payment once, even when the first attempt fails after the metric was written', async () => {
      const inbox = new ConsumerInboxService();
      const consumer = new OutboxFinancialConsumer(dataSource, inbox);
      const first = envelope(300);
      jest.spyOn(inbox, 'recordProcessed').mockRejectedValueOnce(new Error('connection lost'));

      await expect(consumer.process(first)).rejects.toThrow('connection lost');
      expect(await revenue()).toBe(0);

      await consumer.process(first);
      await consumer.process(first);
      await consumer.process(envelope(200));
      expect(await revenue()).toBe(500);
    });
  });

  describe('invoice creation', () => {
    const createInvoiceService = () =>
      new InvoiceService(
        new InvoiceRepository(dataSource.getRepository(Invoice)),
        finance.tenantsService,
        dataSource,
        i18n,
      );

    it.each([BookingStatus.DRAFT, BookingStatus.CANCELLED])('refuses a %s booking', async (status) => {
      const booking = await seedBooking(dataSource, tenantId, { status });
      await expect(inTenant(() => createInvoiceService().createInvoice(booking.id))).rejects.toThrow(
        'invoice.booking_not_confirmed',
      );
      expect(await dataSource.getRepository(Invoice).countBy({ tenantId })).toBe(0);
    });

    it('waits for a cancellation in progress and then refuses', async () => {
      const booking = await seedBooking(dataSource, tenantId);
      let attempt!: Promise<unknown>;
      await dataSource.transaction(async (manager) => {
        await manager.update(
          Booking,
          { id: booking.id, tenantId },
          { status: BookingStatus.CANCELLED, cancelledAt: new Date() },
        );
        attempt = inTenant(() => createInvoiceService().createInvoice(booking.id)).catch((error: unknown) => error);
        await new Promise((resolve) => setTimeout(resolve, 200));
      });
      await expect(attempt).resolves.toMatchObject({ message: 'invoice.booking_not_confirmed' });
    });

    it('creates one invoice when asked twice at the same time', async () => {
      const booking = await seedBooking(dataSource, tenantId, { amountPaid: 400 });
      const [a, b] = await inTenant(() =>
        Promise.all([
          createInvoiceService().createInvoice(booking.id),
          createInvoiceService().createInvoice(booking.id),
        ]),
      );
      expect(a.id).toBe(b.id);
      expect(a).toMatchObject({ amountPaid: 400, balanceDue: 600, currency: Currency.IQD });
    });

    it('prints an invoice for Arabic names, with what is paid and due as stored', async () => {
      const booking = await seedBooking(dataSource, tenantId, { amountPaid: 400 });
      await dataSource.getRepository(Client).update({ tenantId }, { name: 'زينب عبد الله' });
      await dataSource.getRepository(ServicePackage).update({ tenantId }, { name: 'باقة الزفاف (VIP)' });

      const pdf = await inTenant(async () => {
        const invoice = await createInvoiceService().createInvoice(booking.id);
        return createInvoiceService().getInvoicePdf(invoice.id);
      });
      const lines = (await readPdfText(pdf)).map((line) => line.replace(/\s/g, ' '));
      expect(lines).toEqual(expect.arrayContaining([`Tenant ${tenantId}`, 'زينب عبد الله', 'باقة الزفاف (VIP)']));
      expect(lines[lines.indexOf('Amount paid') + 1]).toBe('IQD 400');
      expect(lines[lines.indexOf('Balance due') + 1]).toBe('IQD 600');
    });
  });
});
