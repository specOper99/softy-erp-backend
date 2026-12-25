import type { ConfigService } from '@nestjs/config';
import type { EventBus } from '@nestjs/cqrs';
import { randomUUID } from 'node:crypto';
import type { DataSource, Repository } from 'typeorm';
import { TenantContextService } from '../../../src/common/services/tenant-context.service';
import type { AuditPublisher } from '../../../src/modules/audit/application/audit.publisher';
import type { UpdateBookingDto } from '../../../src/modules/bookings/api/dto';
import { Booking } from '../../../src/modules/bookings/domain/entities/booking.entity';
import { Client } from '../../../src/modules/clients/domain/entities/client.entity';
import { BookingStatus } from '../../../src/modules/bookings/domain/enums/booking-status.enum';
import { BookingPriceChangedEvent } from '../../../src/modules/bookings/domain/events/booking-price-changed.event';
import { BookingRepository } from '../../../src/modules/bookings/infrastructure/booking.repository';
import { BookingFinanceEffectsService } from '../../../src/modules/bookings/application/booking-finance-effects.service';
import { BookingStateMachineService } from '../../../src/modules/bookings/application/booking-state-machine.service';
import { BookingTaskSpawnService } from '../../../src/modules/bookings/application/booking-task-spawn.service';
import { BookingWorkflowService } from '../../../src/modules/bookings/application/booking-workflow.service';
import { BookingsPaymentsService } from '../../../src/modules/bookings/application/bookings-payments.service';
import { BookingsService } from '../../../src/modules/bookings/application/bookings.service';
import type { StaffConflictService } from '../../../src/modules/bookings/application/staff-conflict.service';
import { ServicePackage } from '../../../src/modules/catalog/domain/entities/service-package.entity';
import { ProcessingType } from '../../../src/modules/bookings/domain/entities/processing-type.entity';
import type { FinancePostingPort } from '../../../src/modules/finance/application/ports/finance-posting.port';
import { Transaction } from '../../../src/modules/finance/domain/entities/transaction.entity';
import { PaymentStatus } from '../../../src/modules/finance/domain/enums/payment-status.enum';
import { TransactionType } from '../../../src/modules/finance/domain/enums/transaction-type.enum';
import { FinancialReconciliationFailedEvent } from '../../../src/modules/finance/domain/events/financial-reconciliation-failed.event';
import { BookingPriceChangedHandler } from '../../../src/modules/finance/infrastructure/booking-price-changed.handler';
import { FinanceService } from '../../../src/modules/finance/application/finance.service';
import { Task } from '../../../src/modules/tasks/domain/entities/task.entity';
import { TaskStatus } from '../../../src/modules/tasks/domain/enums/task-status.enum';
import { Tenant } from '../../../src/modules/tenants/domain/entities/tenant.entity';
import { createMockMetricsFactory } from '../../helpers/mock-factories';
import type { User } from '../../../src/modules/users/domain/entities/user.entity';
import { Role } from '../../../src/modules/users/domain/enums/role.enum';
import { createFinanceHarness } from '../../utils/finance-harness';
import { createTestDataSource } from '../../utils/create-test-datasource';

type EventBusSpy = {
  eventBus: EventBus;
  publish: jest.Mock;
  publishedEvents: unknown[];
};

type BookingFixture = {
  booking: Booking;
  taskCount: number;
};

describe('Booking -> Finance Integrity Integration', () => {
  let dataSource: DataSource;
  let tenantRepository: Repository<Tenant>;
  let clientRepository: Repository<Client>;
  let packageRepository: Repository<ServicePackage>;
  let processingTypeRepository: Repository<ProcessingType>;
  let bookingRepository: Repository<Booking>;
  let taskRepository: Repository<Task>;
  let transactionRepository: Repository<Transaction>;

  const createEventBusSpy = (): EventBusSpy => {
    const publishedEvents: unknown[] = [];
    const publish = jest.fn((event: unknown) => {
      publishedEvents.push(event);
    });

    return {
      eventBus: { publish } as unknown as EventBus,
      publish,
      publishedEvents,
    };
  };

  /** The real posting service, or one whose posting step fails. */
  const createFinancePostingPort = (shouldFail = false): FinancePostingPort => {
    const { financeService } = createFinanceHarness(dataSource);
    if (shouldFail) {
      jest
        .spyOn(financeService, 'createTransactionWithManager')
        .mockRejectedValue(new Error('Simulated finance dependency failure'));
    }
    return financeService;
  };

  const createFinanceService = (eventBus: EventBus, shouldFail = false): FinanceService => {
    const findOne = jest.fn(async (id: string) => {
      if (shouldFail) {
        throw new Error('Simulated finance dependency failure');
      }

      const tenant = await tenantRepository.findOneBy({ id });
      if (!tenant) {
        throw new Error(`Tenant ${id} not found`);
      }

      return tenant;
    });

    return new FinanceService(
      {} as never,
      {
        getExchangeRate: jest.fn().mockReturnValue(1),
      } as never,
      {
        findOne,
      } as never,
      {} as never,
      {} as never,
      {} as never,
      {
        invalidateReportCaches: jest.fn().mockResolvedValue(undefined),
      } as never,
      eventBus,
      null,
    );
  };

  const createBookingWorkflowService = (
    financePostingPort: FinancePostingPort,
    eventBus: EventBus,
  ): BookingWorkflowService => {
    const auditPublisher = {
      log: jest.fn().mockResolvedValue(undefined),
    } as unknown as AuditPublisher;

    const configService = {
      get: jest.fn((_key: string, fallback?: number) => fallback),
    } as unknown as ConfigService;

    const staffConflictService = {
      checkPackageStaffAvailability: jest.fn().mockResolvedValue({
        ok: true,
        requiredStaffCount: 0,
        eligibleCount: 0,
        busyCount: 0,
        availableCount: 0,
      }),
    } as unknown as StaffConflictService;

    return new BookingWorkflowService(
      financePostingPort,
      new BookingFinanceEffectsService(financePostingPort),
      new BookingTaskSpawnService(configService),
      auditPublisher,
      dataSource,
      eventBus,
      new BookingStateMachineService(),
      staffConflictService,
      {
        delAvailability: jest.fn().mockResolvedValue(undefined),
      } as never,
    );
  };

  const createBookingsService = (auditLog: jest.Mock = jest.fn()): BookingsService => {
    const staffConflictService = {
      checkPackageStaffAvailability: jest.fn().mockResolvedValue({
        ok: true,
        requiredStaffCount: 0,
        eligibleCount: 0,
        busyCount: 0,
        availableCount: 0,
      }),
    } as unknown as StaffConflictService;

    return new BookingsService(
      new BookingRepository(bookingRepository),
      {} as never,
      dataSource,
      {
        delAvailability: jest.fn().mockResolvedValue(undefined),
      } as never,
      staffConflictService,
      {} as never,
      createMockMetricsFactory() as never,
      {} as never,
      { log: auditLog } as never,
      {} as never,
    );
  };

  const createBookingFixture = async (tenantId: string): Promise<BookingFixture> => {
    const taskCount = 2;
    const subTotal = 1000;
    const taxRate = 10;
    const taxAmount = 100;
    const totalPrice = 1100;

    await tenantRepository.save({
      id: tenantId,
      name: `Tenant ${tenantId.slice(0, 8)}`,
      slug: `tenant-${tenantId.slice(0, 8)}-${randomUUID().slice(0, 8)}`,
    });

    const client = await clientRepository.save({
      name: `Client ${randomUUID()}`,
      email: `client-${randomUUID()}@test.local`,
      phone: '+1000000000',
      tenantId,
    });

    const servicePackage = await packageRepository.save({
      name: `Package ${randomUUID()}`,
      description: 'Booking-finance integration fixture',
      price: subTotal,
      tenantId,
    });

    const processingTypes = await processingTypeRepository.save(
      Array.from({ length: taskCount }, (_, index) => ({
        packageId: servicePackage.id,
        name: `ProcessingType ${index + 1} ${randomUUID()}`,
        description: 'Fixture processing type',
        defaultCommissionAmount: 75,
        price: 0,
        sortOrder: index,
        isActive: true,
        tenantId,
      })),
    );

    const booking = bookingRepository.create({
      clientId: client.id,
      packageId: servicePackage.id,
      eventDate: new Date('2032-01-20T10:00:00.000Z'),
      startTime: '10:00',
      status: BookingStatus.DRAFT,
      subTotal,
      discountAmount: 0,
      taxRate,
      taxAmount,
      totalPrice,
      depositPercentage: 20,
      depositAmount: 220,
      amountPaid: 0,
      refundAmount: 0,
      paymentStatus: PaymentStatus.UNPAID,
      notes: 'Initial booking fixture',
      cancelledAt: null,
      cancellationReason: null,
      completionPercentage: 0,
      tenantId,
    });

    booking.processingTypes = processingTypes;

    await bookingRepository.save(booking);

    return { booking, taskCount };
  };

  beforeAll(async () => {
    dataSource = createTestDataSource();
    await dataSource.initialize();

    tenantRepository = dataSource.getRepository(Tenant);
    clientRepository = dataSource.getRepository(Client);
    packageRepository = dataSource.getRepository(ServicePackage);
    processingTypeRepository = dataSource.getRepository(ProcessingType);
    bookingRepository = dataSource.getRepository(Booking);
    taskRepository = dataSource.getRepository(Task);
    transactionRepository = dataSource.getRepository(Transaction);
  });

  afterAll(async () => {
    if (dataSource?.isInitialized) {
      await dataSource.destroy();
    }
  });

  beforeEach(async () => {
    await dataSource.query(
      'TRUNCATE TABLE "booking_processing_types", "transactions", "tasks", "bookings", "processing_types", "service_packages", "clients", "tenants" CASCADE',
    );
  });

  it('creates booking tasks and finance transaction on successful confirmation', async () => {
    const tenantId = randomUUID();
    const { booking, taskCount } = await createBookingFixture(tenantId);

    const eventBusSpy = createEventBusSpy();
    const financePostingPort = createFinancePostingPort();
    const workflowService = createBookingWorkflowService(financePostingPort, eventBusSpy.eventBus);

    const result = await TenantContextService.run(tenantId, () => workflowService.confirmBooking(booking.id));

    expect(result.tasksCreated).toBe(taskCount);

    const persistedBooking = await bookingRepository.findOneByOrFail({ id: booking.id });
    expect(persistedBooking.status).toBe(BookingStatus.CONFIRMED);

    const tasks = await taskRepository.find({
      where: { bookingId: booking.id, tenantId },
    });
    expect(tasks).toHaveLength(taskCount);
    expect(tasks.every((task) => task.status === TaskStatus.PENDING)).toBe(true);

    const transactions = await transactionRepository.find({
      where: { bookingId: booking.id, tenantId },
    });
    expect(transactions).toHaveLength(1);
    expect(transactions[0]!.type).toBe(TransactionType.INCOME);
    expect(Number(transactions[0]!.amount)).toBe(Number(booking.depositAmount));
  });

  it('rolls back confirmation when finance transaction step fails', async () => {
    const tenantId = randomUUID();
    const { booking } = await createBookingFixture(tenantId);

    const eventBusSpy = createEventBusSpy();
    const financePostingPort = createFinancePostingPort(true);
    const workflowService = createBookingWorkflowService(financePostingPort, eventBusSpy.eventBus);

    await expect(TenantContextService.run(tenantId, () => workflowService.confirmBooking(booking.id))).rejects.toThrow(
      'Simulated finance dependency failure',
    );

    const persistedBooking = await bookingRepository.findOneByOrFail({ id: booking.id });
    expect(persistedBooking.status).toBe(BookingStatus.DRAFT);
    expect(await taskRepository.countBy({ bookingId: booking.id, tenantId })).toBe(0);
    expect(await transactionRepository.countBy({ bookingId: booking.id, tenantId })).toBe(0);
  });

  it.each([
    {
      caseName: 'income adjustment for price increase',
      newSubTotal: 1200,
      newTaxAmount: 120,
      newTotalPrice: 1320,
      expectedType: TransactionType.INCOME,
      expectedDelta: 220,
    },
    {
      caseName: 'expense adjustment for price decrease',
      newSubTotal: 900,
      newTaxAmount: 90,
      newTotalPrice: 990,
      expectedType: TransactionType.EXPENSE,
      expectedDelta: 110,
    },
  ])('creates $caseName from booking price delta', async (testCase) => {
    const tenantId = randomUUID();
    const { booking } = await createBookingFixture(tenantId);

    await transactionRepository.save({
      type: TransactionType.INCOME,
      amount: Number(booking.totalPrice),
      category: 'Booking Payment',
      bookingId: booking.id,
      transactionDate: new Date('2032-01-01T00:00:00.000Z'),
      tenantId,
    });

    await bookingRepository.update(
      { id: booking.id, tenantId },
      {
        subTotal: testCase.newSubTotal,
        taxAmount: testCase.newTaxAmount,
        totalPrice: testCase.newTotalPrice,
      },
    );

    const eventBusSpy = createEventBusSpy();
    const financeService = createFinanceService(eventBusSpy.eventBus);
    const handler = new BookingPriceChangedHandler(financeService, dataSource, eventBusSpy.eventBus);

    await handler.handle(
      new BookingPriceChangedEvent(
        booking.id,
        tenantId,
        Number(booking.subTotal),
        testCase.newSubTotal,
        Number(booking.taxAmount),
        testCase.newTaxAmount,
        Number(booking.totalPrice),
        testCase.newTotalPrice,
        'Contract scope change',
      ),
    );

    const transactions = await transactionRepository.find({
      where: { bookingId: booking.id, tenantId },
      order: { createdAt: 'ASC' },
    });

    expect(transactions).toHaveLength(2);

    const adjustment = transactions.find((tx) => tx.category === 'Booking Price Adjustment');
    expect(adjustment).toBeDefined();
    expect(adjustment?.type).toBe(testCase.expectedType);
    expect(Number(adjustment?.amount)).toBe(testCase.expectedDelta);
    expect(eventBusSpy.publishedEvents.some((event) => event instanceof FinancialReconciliationFailedEvent)).toBe(
      false,
    );
  });

  it('publishes FinancialReconciliationFailedEvent and does not block booking update persistence', async () => {
    const tenantId = randomUUID();
    const { booking } = await createBookingFixture(tenantId);

    const eventBusSpy = createEventBusSpy();
    const auditLog = jest.fn();
    const bookingsService = createBookingsService(auditLog);

    await TenantContextService.run(tenantId, () =>
      bookingsService.update(
        booking.id,
        {
          notes: 'Updated even when reconciliation fails',
        } satisfies UpdateBookingDto,
        {} as never,
      ),
    );

    expect(auditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'UPDATE',
        entityId: booking.id,
        newValues: expect.objectContaining({ changedFields: ['notes'] }),
      }),
    );

    const failingFinanceService = createFinanceService(eventBusSpy.eventBus, true);
    const handler = new BookingPriceChangedHandler(failingFinanceService, dataSource, eventBusSpy.eventBus);

    await expect(
      handler.handle(
        new BookingPriceChangedEvent(
          booking.id,
          tenantId,
          Number(booking.subTotal),
          Number(booking.subTotal) + 100,
          Number(booking.taxAmount),
          Number(booking.taxAmount) + 10,
          Number(booking.totalPrice),
          Number(booking.totalPrice) + 110,
          'Post-signature add-on request',
        ),
      ),
    ).resolves.toBeUndefined();

    const persistedBooking = await bookingRepository.findOneByOrFail({ id: booking.id, tenantId });
    expect(persistedBooking.notes).toBe('Updated even when reconciliation fails');

    const failureEvents = eventBusSpy.publishedEvents.filter(
      (event): event is FinancialReconciliationFailedEvent => event instanceof FinancialReconciliationFailedEvent,
    );
    expect(failureEvents).toHaveLength(1);
    expect(failureEvents[0]!.bookingId).toBe(booking.id);

    const adjustmentTransactions = await transactionRepository.find({
      where: {
        bookingId: booking.id,
        tenantId,
        category: 'Booking Price Adjustment',
      },
    });
    expect(adjustmentTransactions).toHaveLength(0);
  });

  it('rejects payment amounts that exceed remaining booking balance', async () => {
    const tenantId = randomUUID();
    const { booking } = await createBookingFixture(tenantId);
    await bookingRepository.update({ id: booking.id }, { status: BookingStatus.CONFIRMED });
    const payments = new BookingsPaymentsService(createBookingsService(), createFinancePostingPort(), dataSource);
    const pay = (amount: number) =>
      TenantContextService.run(tenantId, () =>
        payments.recordPayment(booking.id, { amount }, { id: randomUUID(), role: Role.ADMIN, tenantId } as User),
      );

    await pay(1000);
    await expect(pay(100.01)).rejects.toThrow('booking.payment_exceeds_balance_due');
    expect(await transactionRepository.countBy({ bookingId: booking.id })).toBe(1);

    await pay(100);
    expect(await bookingRepository.findOneByOrFail({ id: booking.id })).toMatchObject({
      amountPaid: 1100,
      paymentStatus: PaymentStatus.FULLY_PAID,
    });
  });
});
