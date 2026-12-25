import type { EventBus } from '@nestjs/cqrs';
import { randomUUID } from 'node:crypto';
import type { DataSource } from 'typeorm';
import type { CacheUtilsService } from '../../src/common/cache/cache-utils.service';
import type { DistributedLockService } from '../../src/common/services/distributed-lock.service';
import { Booking } from '../../src/modules/bookings/domain/entities/booking.entity';
import { BookingStatus } from '../../src/modules/bookings/domain/enums/booking-status.enum';
import { BookingAmountPaidSyncAdapter } from '../../src/modules/bookings/application/booking-amount-paid-sync.adapter';
import { BookingRepository } from '../../src/modules/bookings/infrastructure/booking.repository';
import { ServicePackage } from '../../src/modules/catalog/domain/entities/service-package.entity';
import { Client } from '../../src/modules/clients/domain/entities/client.entity';
import { CurrencyService } from '../../src/modules/finance/application/currency.service';
import { FinanceService } from '../../src/modules/finance/application/finance.service';
import { FinancialReportService } from '../../src/modules/finance/application/financial-report.service';
import { WalletService } from '../../src/modules/finance/application/wallet.service';
import { DepartmentBudget } from '../../src/modules/finance/domain/entities/department-budget.entity';
import { EmployeeWallet } from '../../src/modules/finance/domain/entities/employee-wallet.entity';
import { PurchaseInvoice } from '../../src/modules/finance/domain/entities/purchase-invoice.entity';
import { Transaction } from '../../src/modules/finance/domain/entities/transaction.entity';
import type { Currency } from '../../src/modules/finance/domain/enums/currency.enum';
import type { TransactionType } from '../../src/modules/finance/domain/enums/transaction-type.enum';
import { DepartmentBudgetRepository } from '../../src/modules/finance/infrastructure/department-budget.repository';
import { PurchaseInvoiceRepository } from '../../src/modules/finance/infrastructure/purchase-invoice.repository';
import { TransactionRepository } from '../../src/modules/finance/infrastructure/transaction.repository';
import { WalletRepository } from '../../src/modules/finance/infrastructure/wallet.repository';
import type { TenantsService } from '../../src/modules/tenants/application/tenants.service';
import { Tenant } from '../../src/modules/tenants/domain/entities/tenant.entity';

/** In-memory cache with the calls the finance code makes. */
export function createMemoryCache(): CacheUtilsService {
  const store = new Map<string, unknown>();
  return {
    get: async (key: string) => store.get(key),
    set: async (key: string, value: unknown) => void store.set(key, value),
    del: async (key: string) => void store.delete(key),
  } as unknown as CacheUtilsService;
}

/** Lock that always lets the caller in, so tests exercise the database guards behind it. */
export const openLock = {
  withLock: async (_key: string, work: () => Promise<unknown>) => work(),
} as unknown as DistributedLockService;

/** The real finance services on a real database; only the cache, event bus and tenant cache are stand-ins. */
export function createFinanceHarness(dataSource: DataSource) {
  const tenants = dataSource.getRepository(Tenant);
  const tenantsService = {
    findAll: () => tenants.find(),
    findAllForJobs: () => tenants.find(),
    findOne: (id: string) => tenants.findOneByOrFail({ id }),
  } as unknown as TenantsService;
  const eventBus = { publish: jest.fn(), publishAll: jest.fn() } as unknown as EventBus;
  const cache = createMemoryCache();

  const transactionRepository = new TransactionRepository(dataSource.getRepository(Transaction));
  const bookingRepository = new BookingRepository(dataSource.getRepository(Booking));
  const walletService = new WalletService(
    new WalletRepository(dataSource.getRepository(EmployeeWallet)),
    eventBus,
    dataSource,
  );
  const reportService = new FinancialReportService(
    transactionRepository,
    new DepartmentBudgetRepository(dataSource.getRepository(DepartmentBudget)),
    new PurchaseInvoiceRepository(dataSource.getRepository(PurchaseInvoice)),
    cache,
    bookingRepository,
    tenantsService,
  );
  const financeService = new FinanceService(
    transactionRepository,
    new CurrencyService(),
    tenantsService,
    {} as never,
    dataSource,
    walletService,
    reportService,
    eventBus,
    new BookingAmountPaidSyncAdapter(),
  );

  return {
    tenantsService,
    eventBus,
    cache,
    transactionRepository,
    bookingRepository,
    walletService,
    reportService,
    financeService,
  };
}

export async function seedTenant(
  dataSource: DataSource,
  overrides: { timezone?: string; baseCurrency?: Currency } = {},
): Promise<string> {
  const id = randomUUID();
  await dataSource.getRepository(Tenant).save({ id, name: `Tenant ${id}`, slug: `tenant-${id}`, ...overrides });
  return id;
}

export async function seedBooking(
  dataSource: DataSource,
  tenantId: string,
  overrides: Partial<Booking> = {},
): Promise<Booking> {
  const client = await dataSource
    .getRepository(Client)
    .save({ name: 'Client', email: `${randomUUID()}@test.local`, phone: '+1000000000', tenantId });
  const servicePackage = await dataSource
    .getRepository(ServicePackage)
    .save({ name: `Package ${randomUUID()}`, description: 'Fixture', price: 1000, tenantId });
  return dataSource.getRepository(Booking).save({
    clientId: client.id,
    packageId: servicePackage.id,
    eventDate: new Date('2026-01-15T10:00:00.000Z'),
    startTime: '10:00',
    status: BookingStatus.CONFIRMED,
    subTotal: 1000,
    discountAmount: 0,
    taxRate: 0,
    taxAmount: 0,
    totalPrice: 1000,
    depositPercentage: 0,
    depositAmount: 0,
    amountPaid: 0,
    refundAmount: 0,
    cancelledAt: overrides.status === BookingStatus.CANCELLED ? new Date() : null,
    tenantId,
    ...overrides,
  });
}

/** Insert a ledger row exactly as given, the way older releases or other modules left it. */
export async function seedLedgerRow(
  dataSource: DataSource,
  tenantId: string,
  row: { type: TransactionType; amount: number; transactionDate: string } & Partial<
    Omit<Transaction, 'type' | 'amount' | 'transactionDate'>
  >,
): Promise<Transaction> {
  return dataSource
    .getRepository(Transaction)
    .save({ exchangeRate: 1, category: 'Fixture', ...row, transactionDate: new Date(row.transactionDate), tenantId });
}
