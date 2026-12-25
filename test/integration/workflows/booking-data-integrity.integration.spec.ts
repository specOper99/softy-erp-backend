import { BadRequestException, ConflictException } from '@nestjs/common';
import type { EventBus } from '@nestjs/cqrs';
import { addDays } from 'date-fns';
import { randomUUID } from 'node:crypto';
import type { DataSource, EntityManager } from 'typeorm';
import { OutboxEvent } from '../../../src/common/entities/outbox-event.entity';
import { TenantContextService } from '../../../src/common/services/tenant-context.service';
import { BookingAmountPaidSyncAdapter } from '../../../src/modules/bookings/application/booking-amount-paid-sync.adapter';
import { BookingExportService } from '../../../src/modules/bookings/application/booking-export.service';
import { BookingFinanceEffectsService } from '../../../src/modules/bookings/application/booking-finance-effects.service';
import { BookingStateMachineService } from '../../../src/modules/bookings/application/booking-state-machine.service';
import { BookingTaskSpawnService } from '../../../src/modules/bookings/application/booking-task-spawn.service';
import { BookingWorkflowService } from '../../../src/modules/bookings/application/booking-workflow.service';
import { BookingsPaymentsService } from '../../../src/modules/bookings/application/bookings-payments.service';
import { BookingsPricingService } from '../../../src/modules/bookings/application/bookings-pricing.service';
import { BookingsService } from '../../../src/modules/bookings/application/bookings.service';
import { StaffConflictService } from '../../../src/modules/bookings/application/staff-conflict.service';
import type { BookingCursorFilterDto } from '../../../src/modules/bookings/api/dto';
import { BookingFilterDto } from '../../../src/modules/bookings/api/dto';
import { Booking } from '../../../src/modules/bookings/domain/entities/booking.entity';
import { ProcessingType } from '../../../src/modules/bookings/domain/entities/processing-type.entity';
import { BookingStatus } from '../../../src/modules/bookings/domain/enums/booking-status.enum';
import { getTenantTimeZone } from '../../../src/modules/bookings/domain/utils/booking-schedule.helper';
import { BookingRepository } from '../../../src/modules/bookings/infrastructure/booking.repository';
import { ProcessingTypeRepository } from '../../../src/modules/bookings/infrastructure/processing-type.repository';
import { ServicePackage } from '../../../src/modules/catalog/domain/entities/service-package.entity';
import { ClientsService } from '../../../src/modules/clients/application/clients.service';
import { Client } from '../../../src/modules/clients/domain/entities/client.entity';
import { ClientRepository } from '../../../src/modules/clients/infrastructure/client.repository';
import { FinanceService } from '../../../src/modules/finance/application/finance.service';
import { WalletService } from '../../../src/modules/finance/application/wallet.service';
import { EmployeeWallet } from '../../../src/modules/finance/domain/entities/employee-wallet.entity';
import { Invoice, InvoiceStatus } from '../../../src/modules/finance/domain/entities/invoice.entity';
import { Transaction } from '../../../src/modules/finance/domain/entities/transaction.entity';
import { calendarDateInZone } from '../../../src/modules/finance/domain/helpers/calendar-date.util';
import { ProcessingTypeEligibility } from '../../../src/modules/hr/domain/entities/processing-type-eligibility.entity';
import { StaffAvailabilitySlot } from '../../../src/modules/hr/domain/entities/staff-availability-slot.entity';
import { TaskAssigneeService } from '../../../src/modules/tasks/application/task-assignee.service';
import { TasksExportService } from '../../../src/modules/tasks/application/tasks-export.service';
import { TasksService } from '../../../src/modules/tasks/application/tasks.service';
import { TaskFilterDto } from '../../../src/modules/tasks/api/dto';
import { TaskAssignee } from '../../../src/modules/tasks/domain/entities/task-assignee.entity';
import { Task } from '../../../src/modules/tasks/domain/entities/task.entity';
import { TaskAssigneeRole } from '../../../src/modules/tasks/domain/enums/task-assignee-role.enum';
import { TaskStatus } from '../../../src/modules/tasks/domain/enums/task-status.enum';
import { TaskAssigneeRepository } from '../../../src/modules/tasks/infrastructure/task-assignee.repository';
import { TaskRepository } from '../../../src/modules/tasks/infrastructure/task.repository';
import { Tenant } from '../../../src/modules/tenants/domain/entities/tenant.entity';
import { User } from '../../../src/modules/users/domain/entities/user.entity';
import { Role } from '../../../src/modules/users/domain/enums/role.enum';
import { createMockMetricsFactory } from '../../helpers/mock-factories';
import { createTestDataSource } from '../../utils/create-test-datasource';

const EVENT_DATE = new Date('2032-03-10T07:00:00.000Z'); // 10:00 in Baghdad
const COMMISSION = 50;

/** Bookings, tasks, wallets and ledger wired together for real; only events, audit and caches are stubbed. */
describe('Booking, staff and commission integrity', () => {
  let dataSource: DataSource;
  let workflow: BookingWorkflowService;
  let bookings: BookingsService;
  let payments: BookingsPaymentsService;
  let assignees: TaskAssigneeService;
  let tasks: TasksService;
  let finance: FinanceService;

  let tenantId: string;
  let admin: User;
  let client: Client;
  let pkg: ServicePackage;
  let service: ProcessingType;

  const inTenant = <T>(work: () => Promise<T>): Promise<T> => TenantContextService.run(tenantId, work);

  const createUser = (role = Role.FIELD_STAFF): Promise<User> =>
    dataSource.getRepository(User).save({
      email: `${randomUUID()}@test.local`,
      passwordHash: 'hash',
      role,
      isActive: true,
      tenantId,
    });

  const createPhotographer = async (): Promise<User> => {
    const user = await createUser();
    await dataSource
      .getRepository(ProcessingTypeEligibility)
      .save({ userId: user.id, processingTypeId: service.id, tenantId });
    return user;
  };

  const createDraft = (overrides: Partial<Booking> = {}): Promise<Booking> =>
    dataSource.getRepository(Booking).save(
      dataSource.getRepository(Booking).create({
        clientId: client.id,
        packageId: pkg.id,
        eventDate: EVENT_DATE,
        startTime: '10:00',
        durationMinutes: 120,
        status: BookingStatus.DRAFT,
        subTotal: 1000,
        discountAmount: 0,
        taxRate: 0,
        taxAmount: 0,
        totalPrice: 1000,
        depositPercentage: 0,
        depositAmount: 0,
        amountPaid: 0,
        refundAmount: 0,
        processingTypes: [service],
        tenantId,
        ...overrides,
      }),
    );

  /** Confirms with the override, so tests about something else do not depend on staffing. */
  const createConfirmed = async (overrides: Partial<Booking> = {}): Promise<{ booking: Booking; task: Task }> => {
    const booking = await createDraft(overrides);
    await inTenant(() => workflow.confirmBooking(booking.id, true));
    const task = await dataSource.getRepository(Task).findOneByOrFail({ bookingId: booking.id });
    return { booking, task };
  };

  const reload = (booking: Booking): Promise<Booking> =>
    dataSource.getRepository(Booking).findOneOrFail({
      where: { id: booking.id },
      relations: ['processingTypes'],
      withDeleted: true,
    });

  const reloadTask = (task: Task): Promise<Task> => dataSource.getRepository(Task).findOneByOrFail({ id: task.id });

  const walletOf = async (user: User): Promise<{ pending: number; payable: number }> => {
    const wallet = await dataSource.getRepository(EmployeeWallet).findOneBy({ userId: user.id, tenantId });
    return { pending: Number(wallet?.pendingBalance ?? 0), payable: Number(wallet?.payableBalance ?? 0) };
  };

  const ledgerOf = (booking: Booking): Promise<Transaction[]> =>
    dataSource.getRepository(Transaction).findBy({ bookingId: booking.id });

  const pay = (booking: Booking, amount: number, idempotencyKey?: string): Promise<void> =>
    inTenant(() =>
      payments.recordPayment(booking.id, { amount, paymentMethod: 'Cash', idempotencyKey } as never, admin),
    );

  /** Holds a lock on a row, starts `racer`, then applies `change` and commits, so the racer finds it changed. */
  const raceAgainst = async <T>(
    lock: (manager: EntityManager) => Promise<unknown>,
    racer: () => Promise<T>,
    change: (manager: EntityManager) => Promise<unknown>,
  ): Promise<PromiseSettledResult<T>> => {
    let racing: Promise<PromiseSettledResult<T>[]> | undefined;
    await dataSource.transaction(async (manager) => {
      await lock(manager);
      racing = Promise.allSettled([racer()]);
      // Long enough for the racer to pass its unlocked checks and queue on the row.
      await new Promise((resolve) => setTimeout(resolve, 400));
      await change(manager);
    });
    const [result] = (await racing)!;
    return result!;
  };

  const lockRow = (entity: typeof Booking | typeof Task, id: string) => (manager: EntityManager) =>
    manager.findOneOrFail(entity as typeof Booking, { where: { id }, lock: { mode: 'pessimistic_write' } });

  beforeAll(async () => {
    dataSource = createTestDataSource();
    await dataSource.initialize();

    const eventBus = { publish: jest.fn() } as unknown as EventBus;
    const audit = { log: jest.fn().mockResolvedValue(undefined) } as never;
    const cache = { delAvailability: jest.fn().mockResolvedValue(undefined) } as never;
    const reports = { invalidateReportCaches: jest.fn().mockResolvedValue(undefined) } as never;
    const tenants = { findOne: (id: string) => dataSource.getRepository(Tenant).findOneByOrFail({ id }) } as never;
    const catalog = {
      findPackageById: (id: string) => dataSource.getRepository(ServicePackage).findOneByOrFail({ id }),
    } as never;

    const wallets = new WalletService({} as never, eventBus, dataSource);
    finance = new FinanceService(
      {} as never,
      { getExchangeRate: () => 1 } as never,
      tenants,
      {} as never,
      dataSource,
      wallets,
      reports,
      eventBus,
      new BookingAmountPaidSyncAdapter(),
    );

    const taskRepository = new TaskRepository(dataSource.getRepository(Task));
    const taskAssigneeRepository = new TaskAssigneeRepository(dataSource.getRepository(TaskAssignee));
    const processingTypeRepository = new ProcessingTypeRepository(dataSource.getRepository(ProcessingType));
    const bookingRepository = new BookingRepository(dataSource.getRepository(Booking));
    const staffConflict = new StaffConflictService(dataSource);

    workflow = new BookingWorkflowService(
      finance,
      new BookingFinanceEffectsService(finance),
      new BookingTaskSpawnService({ get: (_key: string, fallback: number) => fallback } as never),
      audit,
      dataSource,
      eventBus,
      new BookingStateMachineService(),
      staffConflict,
      cache,
    );
    bookings = new BookingsService(
      bookingRepository,
      catalog,
      dataSource,
      cache,
      staffConflict,
      { isEnabled: () => true } as never,
      createMockMetricsFactory() as never,
      processingTypeRepository,
      audit,
      new BookingsPricingService(),
    );
    payments = new BookingsPaymentsService(bookings, finance, dataSource);
    assignees = new TaskAssigneeService(taskRepository, taskAssigneeRepository, finance, audit, eventBus, dataSource);
    tasks = new TasksService(taskRepository, wallets, audit, dataSource, eventBus, {} as never, taskAssigneeRepository);
  });

  afterAll(async () => {
    if (dataSource?.isInitialized) {
      await dataSource.destroy();
    }
  });

  beforeEach(async () => {
    await dataSource.query('TRUNCATE TABLE "tenants" CASCADE');
    tenantId = randomUUID();
    await dataSource.getRepository(Tenant).save({
      id: tenantId,
      name: 'Studio',
      slug: `studio-${tenantId.slice(0, 8)}`,
      timezone: 'Asia/Baghdad',
    });
    admin = await createUser(Role.ADMIN);
    client = await dataSource
      .getRepository(Client)
      .save({ name: 'Client', email: 'client@test.local', phone: '+100', tenantId });
    pkg = await dataSource.getRepository(ServicePackage).save({
      name: 'Wedding',
      price: 1000,
      durationMinutes: 120,
      requiredStaffCount: 1,
      tenantId,
    });
    service = await dataSource.getRepository(ProcessingType).save({
      packageId: pkg.id,
      name: 'Photography',
      defaultCommissionAmount: COMMISSION,
      price: 0,
      sortOrder: 0,
      isActive: true,
      tenantId,
    });
  });

  describe('assigning staff and paying commission', () => {
    it('saves the new assignee and moves the commission from pending to payable exactly once', async () => {
      const [first, second] = [await createUser(), await createUser()];
      const { task } = await createConfirmed();

      await inTenant(() => assignees.assignTask(task.id, { userId: first.id }));
      expect(await walletOf(first)).toEqual({ pending: COMMISSION, payable: 0 });

      await inTenant(() => assignees.assignTask(task.id, { userId: second.id }));
      expect((await reloadTask(task)).assignedUserId).toBe(second.id);
      expect(await walletOf(first)).toEqual({ pending: 0, payable: 0 });
      expect(await walletOf(second)).toEqual({ pending: COMMISSION, payable: 0 });

      await inTenant(() => assignees.assignTask(task.id, { userId: second.id }));
      expect(await walletOf(second)).toEqual({ pending: COMMISSION, payable: 0 });

      await inTenant(() => tasks.completeTask(task.id, admin));
      expect(await walletOf(second)).toEqual({ pending: 0, payable: COMMISSION });

      await expect(inTenant(() => assignees.assignTask(task.id, { userId: first.id }))).rejects.toThrow(
        BadRequestException,
      );
      expect(await walletOf(second)).toEqual({ pending: 0, payable: COMMISSION });
    });

    it('pays a task whose pending was never credited without touching what other tasks are owed', async () => {
      const user = await createUser();
      const { task: legacyTask } = await createConfirmed();
      const { task: creditedTask } = await createConfirmed({ startTime: '15:00' });
      await dataSource.getRepository(Task).update(legacyTask.id, { assignedUserId: user.id });
      await inTenant(() => assignees.assignTask(creditedTask.id, { userId: user.id }));

      await inTenant(() => tasks.completeTask(legacyTask.id, admin));
      expect(await walletOf(user)).toEqual({ pending: COMMISSION, payable: COMMISSION });

      await inTenant(() => tasks.completeTask(creditedTask.id, admin));
      expect(await walletOf(user)).toEqual({ pending: 0, payable: 2 * COMMISSION });
    });

    it('keeps the first assignee, and their pay, when a colleague is added', async () => {
      const [lead, assistant, newLead] = [await createUser(), await createUser(), await createUser()];
      const { task } = await createConfirmed();
      await inTenant(() => assignees.assignTask(task.id, { userId: lead.id }));

      await inTenant(() => assignees.addTaskAssignee(task.id, { userId: assistant.id, commissionSnapshot: 20 }));
      expect((await reloadTask(task)).assignedUserId).toBe(lead.id);

      await inTenant(() => assignees.assignTask(task.id, { userId: newLead.id }));
      const rows = await dataSource.getRepository(TaskAssignee).findBy({ taskId: task.id });
      expect(rows.map((row) => [row.userId, row.role]).sort()).toEqual(
        [
          [newLead.id, TaskAssigneeRole.LEAD],
          [assistant.id, TaskAssigneeRole.ASSISTANT],
        ].sort(),
      );
      expect(await walletOf(lead)).toEqual({ pending: 0, payable: 0 });

      await inTenant(() => tasks.completeTask(task.id, admin));
      expect(await walletOf(newLead)).toEqual({ pending: 0, payable: COMMISSION });
      expect(await walletOf(assistant)).toEqual({ pending: 0, payable: 20 });
    });

    it('makes a new LEAD the saved assignee, and clears it when the LEAD is removed', async () => {
      const [first, lead] = [await createUser(), await createUser()];
      const { task } = await createConfirmed();
      await inTenant(() => assignees.assignTask(task.id, { userId: first.id }));

      await inTenant(() => assignees.addTaskAssignee(task.id, { userId: lead.id, role: TaskAssigneeRole.LEAD }));
      expect((await reloadTask(task)).assignedUserId).toBe(lead.id);

      await inTenant(() => assignees.removeTaskAssignee(task.id, lead.id));
      expect((await reloadTask(task)).assignedUserId).toBeNull();
      expect(await walletOf(lead)).toEqual({ pending: 0, payable: 0 });
      expect(await walletOf(first)).toEqual({ pending: COMMISSION, payable: 0 });
    });

    it('cancels a booking whose task never credited its pending', async () => {
      const [legacy, credited] = [await createUser(), await createUser()];
      const { booking, task } = await createConfirmed();
      const { booking: other, task: otherTask } = await createConfirmed({ startTime: '15:00' });
      await dataSource.getRepository(Task).update(task.id, { assignedUserId: legacy.id });
      await inTenant(() => assignees.assignTask(otherTask.id, { userId: credited.id }));

      await inTenant(() => workflow.cancelBooking(booking.id));
      await inTenant(() => workflow.cancelBooking(other.id));

      expect((await reload(booking)).status).toBe(BookingStatus.CANCELLED);
      expect(await walletOf(credited)).toEqual({ pending: 0, payable: 0 });
    });
  });

  describe('double booking', () => {
    it('lets only one booking take the last photographer, and lets an admin force the second', async () => {
      await createPhotographer();
      const [first, second] = [await createDraft(), await createDraft({ startTime: '11:00' })];

      await inTenant(() => workflow.confirmBooking(first.id));
      await expect(inTenant(() => workflow.confirmBooking(second.id))).rejects.toThrow(ConflictException);
      expect((await reload(second)).status).toBe(BookingStatus.DRAFT);

      await inTenant(() => workflow.confirmBooking(second.id, true));
      expect((await reload(second)).status).toBe(BookingStatus.CONFIRMED);
    });

    it('confirms back-to-back bookings with one photographer', async () => {
      await createPhotographer();
      const [first, second, third] = [
        await createDraft({ startTime: '08:00' }),
        await createDraft({ startTime: '12:00' }),
        await createDraft({ startTime: '10:00' }),
      ];
      for (const booking of [first, second, third]) {
        await inTenant(() => workflow.confirmBooking(booking.id));
      }
      expect((await reload(third)).status).toBe(BookingStatus.CONFIRMED);
    });

    it('does not count a booking twice once its staff are assigned', async () => {
      const [first] = [await createPhotographer(), await createPhotographer()];
      const { task } = await createConfirmed();
      await inTenant(() => assignees.assignTask(task.id, { userId: first.id }));

      const second = await createDraft();
      await inTenant(() => workflow.confirmBooking(second.id));
      expect((await reload(second)).status).toBe(BookingStatus.CONFIRMED);
    });

    it('lets only one of several simultaneous confirms through', async () => {
      await createPhotographer();
      const drafts = [await createDraft(), await createDraft(), await createDraft(), await createDraft()];

      const results = await Promise.allSettled(
        drafts.map((draft) => inTenant(() => workflow.confirmBooking(draft.id))),
      );

      expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
      for (const result of results) {
        if (result.status === 'rejected') expect(result.reason).toBeInstanceOf(ConflictException);
      }
    });

    it('refuses to assign someone who works elsewhere at that time, unless forced', async () => {
      const user = await createUser();
      const { task } = await createConfirmed();
      const { task: overlapping } = await createConfirmed({ startTime: '11:00' });
      const { task: later } = await createConfirmed({ startTime: '12:00' });
      await inTenant(() => assignees.assignTask(task.id, { userId: user.id }));

      await expect(inTenant(() => assignees.assignTask(overlapping.id, { userId: user.id }))).rejects.toThrow(
        ConflictException,
      );
      await expect(inTenant(() => assignees.addTaskAssignee(overlapping.id, { userId: user.id }))).rejects.toThrow(
        ConflictException,
      );
      expect((await reloadTask(overlapping)).assignedUserId).toBeNull();
      expect(await walletOf(user)).toEqual({ pending: COMMISSION, payable: 0 });

      await inTenant(() => assignees.assignTask(later.id, { userId: user.id }));
      await inTenant(() => assignees.assignTask(overlapping.id, { userId: user.id, skipAvailabilityCheck: true }));
      expect((await reloadTask(overlapping)).assignedUserId).toBe(user.id);
    });

    it('treats somebody on leave that day as not available', async () => {
      const user = await createPhotographer();
      const { booking, task } = await createConfirmed();
      const nextDay = await createDraft({ eventDate: addDays(booking.eventDate, 1) });
      const date = calendarDateInZone(booking.eventDate, await getTenantTimeZone(dataSource.manager, tenantId));
      await dataSource.query(
        `INSERT INTO attendance (tenant_id, user_id, date, status, leave_type) VALUES ($1, $2, $3, 'LEAVE', 'ANNUAL')`,
        [tenantId, user.id, date],
      );

      await expect(inTenant(() => assignees.assignTask(task.id, { userId: user.id }))).rejects.toThrow(
        ConflictException,
      );
      const sameDay = await createDraft({ startTime: '18:00' });
      await expect(inTenant(() => workflow.confirmBooking(sameDay.id))).rejects.toThrow(ConflictException);
      await inTenant(() => workflow.confirmBooking(nextDay.id));
      await inTenant(() => assignees.assignTask(task.id, { userId: user.id, skipAvailabilityCheck: true }));
    });

    it('lets only one of two simultaneous assignments of the same person through', async () => {
      const user = await createUser();
      await dataSource
        .getRepository(EmployeeWallet)
        .save({ userId: user.id, pendingBalance: 0, payableBalance: 0, tenantId });
      const [first, second] = [await createConfirmed(), await createConfirmed()];

      const results = await Promise.allSettled(
        [first, second].map(({ task }) => inTenant(() => assignees.assignTask(task.id, { userId: user.id }))),
      );

      expect(results.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected']);
      expect(results.find((result) => result.status === 'rejected')).toMatchObject({
        reason: { message: 'tasks.staff_time_conflict' },
      });
      expect(await walletOf(user)).toEqual({ pending: COMMISSION, payable: 0 });
    });

    it('refuses to reschedule onto a time the assigned person is taken, even when others are free', async () => {
      const [user] = [await createPhotographer(), await createPhotographer(), await createPhotographer()];
      const { task } = await createConfirmed();
      const { booking, task: movedTask } = await createConfirmed({ startTime: '16:00' });
      await inTenant(() => assignees.assignTask(task.id, { userId: user.id }));
      await inTenant(() => assignees.assignTask(movedTask.id, { userId: user.id }));
      const target = { eventDate: EVENT_DATE.toISOString(), startTime: '11:00' };

      await expect(inTenant(() => workflow.rescheduleBooking(booking.id, target))).rejects.toThrow(
        'booking.assigned_staff_conflict',
      );
      await inTenant(() => workflow.rescheduleBooking(booking.id, target, true));
      expect((await reload(booking)).startTime).toBe('11:00');
    });

    it("reads the weekday and the overlap in the studio's timezone", async () => {
      const user = await createPhotographer();
      // 01:00 on Monday 2032-03-08 in Baghdad is still Sunday in UTC.
      const mondayNight = new Date('2032-03-07T22:00:00.000Z');
      await dataSource.getRepository(StaffAvailabilitySlot).save([
        { userId: user.id, dayOfWeek: 0, startTime: '09:00', endTime: '17:00', effectiveFrom: '2031-01-01', tenantId },
        { userId: user.id, dayOfWeek: 1, startTime: '00:00', endTime: '05:00', effectiveFrom: '2032-03-08', tenantId },
      ] as never);
      const check = (eventDate: string, startTime: string) =>
        inTenant(() => bookings.checkAvailability({ packageId: pkg.id, eventDate, startTime } as never));

      expect((await check(mondayNight.toISOString(), '01:00')).available).toBe(true);
      expect((await check('2032-03-08', '01:00')).available).toBe(true);
      expect((await check('2032-03-07', '01:00')).available).toBe(false);

      // Booked 23:00-01:00 on Sunday night; 00:30 on Monday overlaps it.
      await createConfirmed({ eventDate: new Date('2032-03-07T20:00:00.000Z'), startTime: '23:00' });
      expect((await check('2032-03-08', '00:30')).available).toBe(false);
      expect((await check('2032-03-08', '01:00')).available).toBe(true);
    });
  });

  describe('changes racing each other', () => {
    it('rejects a payment on a booking that is cancelled first', async () => {
      const { booking } = await createConfirmed();
      const result = await raceAgainst(
        lockRow(Booking, booking.id),
        () => pay(booking, 100),
        (manager) => manager.update(Booking, booking.id, { status: BookingStatus.CANCELLED, cancelledAt: new Date() }),
      );

      expect(result.status).toBe('rejected');
      expect(await ledgerOf(booking)).toHaveLength(0);
    });

    it('does not lose a payment recorded while the booking is being completed', async () => {
      const { booking } = await createConfirmed();
      await dataSource.getRepository(Task).update({ bookingId: booking.id }, { status: TaskStatus.COMPLETED });
      const result = await raceAgainst(
        lockRow(Booking, booking.id),
        () => inTenant(() => workflow.completeBooking(booking.id)),
        (manager) => manager.update(Booking, booking.id, { amountPaid: 400 }),
      );

      expect(result.status).toBe('fulfilled');
      expect(await reload(booking)).toMatchObject({ status: BookingStatus.COMPLETED, amountPaid: 400 });
    });

    it('rejects a draft edit when the booking is confirmed first', async () => {
      const booking = await createDraft();
      const result = await raceAgainst(
        lockRow(Booking, booking.id),
        () => inTenant(() => bookings.update(booking.id, { startTime: '18:00' }, admin)),
        (manager) => manager.update(Booking, booking.id, { status: BookingStatus.CONFIRMED }),
      );

      expect(result.status).toBe('rejected');
      expect((await reload(booking)).startTime).toBe('10:00');
    });

    it('does not restart a task that is completed first', async () => {
      const { task } = await createConfirmed();
      const result = await raceAgainst(
        lockRow(Task, task.id),
        () => inTenant(() => tasks.startTask(task.id, admin)),
        (manager) => manager.update(Task, task.id, { status: TaskStatus.COMPLETED }),
      );

      expect(result.status).toBe('rejected');
      expect((await reloadTask(task)).status).toBe(TaskStatus.COMPLETED);
    });
  });

  describe('money', () => {
    it('refunds once however often the same request arrives, and never reuses a key for something else', async () => {
      const { booking } = await createConfirmed();
      const { booking: other } = await createConfirmed({ startTime: '15:00' });
      const refund = (target: Booking, idempotencyKey: string) =>
        inTenant(() => payments.recordRefund(target.id, { amount: 100, idempotencyKey } as never, admin));
      const paymentKey = 'payment-key-000001';
      await pay(booking, 500, paymentKey);
      await pay(other, 500);

      await Promise.all([refund(booking, 'refund-key-000001'), refund(booking, 'refund-key-000001')]);
      await refund(booking, 'refund-key-000001');

      expect((await ledgerOf(booking)).filter((row) => row.category === 'Booking Refund')).toHaveLength(1);
      expect(await reload(booking)).toMatchObject({ amountPaid: 400, refundAmount: 100 });
      const events = await dataSource.getRepository(OutboxEvent).findBy({ type: 'RefundRecordedEvent' });
      expect(events.filter((event) => event.aggregateId === booking.id)).toHaveLength(1);

      await expect(refund(other, 'refund-key-000001')).rejects.toThrow(ConflictException);
      await expect(refund(booking, paymentKey)).rejects.toThrow(ConflictException);
      await expect(pay(booking, 50, 'refund-key-000001')).rejects.toThrow(ConflictException);
      expect((await reload(other)).amountPaid).toBe(500);

      // Two bookings, so no shared row lock: the unique index decides.
      const results = await Promise.allSettled([
        refund(booking, 'refund-key-000002'),
        refund(other, 'refund-key-000002'),
      ]);
      expect(results.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected']);
      expect(results.find((result) => result.status === 'rejected')).toMatchObject({
        reason: { message: 'booking.payment_idempotency_conflict' },
      });

      // A deliberate second refund carries its own key.
      await refund(booking, 'refund-key-000003');
      expect((await ledgerOf(booking)).length).toBeGreaterThanOrEqual(3);
    });

    it('tells the client what they had paid when the booking is cancelled', async () => {
      const { booking } = await createConfirmed();
      await pay(booking, 500);
      await inTenant(() => payments.recordRefund(booking.id, { amount: 100 } as never, admin));

      await inTenant(() => workflow.cancelBooking(booking.id));

      const event = await dataSource
        .getRepository(OutboxEvent)
        .findOneByOrFail({ type: 'BookingCancelledEvent', aggregateId: booking.id });
      expect(event.payload).toMatchObject({ amountPaid: 400, refundAmount: 100 });
      expect((await reload(booking)).amountPaid).toBe(0);
    });

    it('cancels a booking whose payments do not add up exactly in floating point', async () => {
      const { booking } = await createConfirmed();
      await pay(booking, 100.1);
      await pay(booking, 200.2);

      await inTenant(() => workflow.cancelBooking(booking.id));

      const reversal = (await ledgerOf(booking)).find((row) => row.category === 'Booking Reversal');
      expect(Number(reversal?.amount)).toBe(-300.3);
    });

    it('charges the exact rest of the deposit on confirm', async () => {
      const booking = await createDraft({ depositAmount: 275.1, amountPaid: 100.2 });
      await inTenant(() => workflow.confirmBooking(booking.id, true));

      expect((await ledgerOf(booking)).map((row) => Number(row.amount))).toEqual([174.9]);
      expect(Number((await reload(booking)).amountPaid)).toBe(275.1);
    });

    it('reverses what is left when a cancelled booking has a voided payment', async () => {
      const { booking } = await createConfirmed();
      await pay(booking, 100);
      const [wrong] = await ledgerOf(booking);
      await inTenant(() => finance.voidTransaction(wrong!.id));
      await pay(booking, 100);

      await inTenant(() => workflow.cancelBooking(booking.id));

      const rows = await ledgerOf(booking);
      expect(rows.filter((row) => row.category === 'Booking Reversal').map((row) => Number(row.amount))).toEqual([
        -100,
      ]);
      expect(rows.reduce((sum, row) => sum + Number(row.amount), 0)).toBe(0);
    });

    it('takes a voided payment or refund off the invoice as well', async () => {
      const { booking } = await createConfirmed();
      const invoices = dataSource.getRepository(Invoice);
      const invoice = await invoices.save(
        invoices.create({
          invoiceNumber: 'INV-1',
          bookingId: booking.id,
          clientId: client.id,
          issueDate: new Date(),
          dueDate: new Date(),
          items: [],
          subTotal: 1000,
          taxRate: 0,
          taxTotal: 0,
          amountPaid: 0,
          totalAmount: 1000,
          balanceDue: 1000,
          tenantId,
        }),
      );
      const state = async () => {
        const [current, paid] = [await invoices.findOneByOrFail({ id: invoice.id }), await reload(booking)];
        return [current.amountPaid, current.balanceDue, current.status, paid.amountPaid, paid.refundAmount];
      };

      await pay(booking, 1000);
      await inTenant(() => payments.recordRefund(booking.id, { amount: 300 } as never, admin));
      expect(await state()).toEqual([700, 300, InvoiceStatus.PARTIALLY_PAID, 700, 300]);

      const refund = (await ledgerOf(booking)).find((row) => row.category === 'Booking Refund');
      await inTenant(() => finance.voidTransaction(refund!.id));
      expect(await state()).toEqual([1000, 0, InvoiceStatus.PAID, 1000, 0]);

      const payment = (await ledgerOf(booking)).find((row) => row.category === 'Booking Payment');
      await inTenant(() => finance.voidTransaction(payment!.id));
      expect(await state()).toEqual([0, 1000, InvoiceStatus.DRAFT, 0, 0]);
    });
  });

  describe('booking lifecycle', () => {
    it('duplicates the discount and the services, not only the total', async () => {
      const booking = await createDraft({ discountAmount: 50, totalPrice: 950 });
      const copy = await reload(await inTenant(() => workflow.duplicateBooking(booking.id)));

      expect(copy).toMatchObject({ discountAmount: 50, totalPrice: 950 });
      expect(copy.processingTypes.map((pt) => pt.id)).toEqual([service.id]);
      expect(await reload(booking)).toMatchObject({ processingTypes: [{ id: service.id }] });
    });

    it('completes a booking that was confirmed without services', async () => {
      const booking = await createDraft({ processingTypes: [] });
      await inTenant(() => workflow.confirmBooking(booking.id, true));
      await inTenant(() => workflow.completeBooking(booking.id));
      expect((await reload(booking)).status).toBe(BookingStatus.COMPLETED);
    });

    it('reprices a draft when only its services change, and keeps the quoted price otherwise', async () => {
      const album = await dataSource
        .getRepository(ProcessingType)
        .save({ packageId: pkg.id, name: 'Album', price: 200, defaultCommissionAmount: 0, tenantId });
      const booking = await createDraft();

      await inTenant(() => bookings.update(booking.id, { processingTypeIds: [service.id, album.id] } as never, admin));
      expect((await reload(booking)).totalPrice).toBe(1200);

      await dataSource.getRepository(ServicePackage).update(pkg.id, { price: 5000 });
      await inTenant(() =>
        bookings.update(
          booking.id,
          {
            notes: 'Bring lights',
            packageId: pkg.id,
            eventDate: EVENT_DATE.toISOString(),
            startTime: '10:00',
            processingTypeIds: [album.id, service.id],
          } as never,
          admin,
        ),
      );
      expect(await reload(booking)).toMatchObject({ notes: 'Bring lights', totalPrice: 1200 });

      await inTenant(() => workflow.confirmBooking(booking.id, true));
      await expect(
        inTenant(() => bookings.update(booking.id, { processingTypeIds: [service.id] } as never, admin)),
      ).rejects.toThrow('booking.services_locked_after_confirm');
      await inTenant(() =>
        bookings.update(booking.id, { notes: 'x', processingTypeIds: [service.id, album.id] } as never, admin),
      );
      expect((await reload(booking)).processingTypes).toHaveLength(2);
    });

    it('deletes only drafts without money, and re-checks staff when restoring a confirmed booking', async () => {
      const draft = await createDraft();
      await inTenant(() => bookings.remove(draft.id, undefined, admin));
      expect(await reload(draft)).toMatchObject({ deletedAt: expect.any(Date), deletedBy: admin.id });
      await inTenant(() => bookings.restore(draft.id));
      expect(await reload(draft)).toMatchObject({ deletedAt: null, deletedBy: null });

      const paidDraft = await createDraft({ amountPaid: 100 });
      const { booking: confirmed } = await createConfirmed();
      for (const booking of [paidDraft, confirmed]) {
        await expect(inTenant(() => bookings.remove(booking.id, undefined, admin))).rejects.toThrow(
          'booking.delete_requires_cancel',
        );
      }

      // Deleted before this rule existed; its slot has been given away since.
      await createPhotographer();
      await dataSource.getRepository(Booking).update(confirmed.id, { deletedAt: new Date() });
      const next = await createDraft();
      await inTenant(() => workflow.confirmBooking(next.id));
      await expect(inTenant(() => bookings.restore(confirmed.id))).rejects.toThrow(ConflictException);
      await inTenant(() => bookings.restore(confirmed.id, true));
      expect((await reload(confirmed)).deletedAt).toBeNull();
    });
  });

  describe('lists and exports', () => {
    it("includes the whole last day of a date filter, in the studio's timezone", async () => {
      const lateOnTheLastDay = await createDraft({ eventDate: new Date('2032-03-31T20:30:00.000Z') });
      const firstOfNextMonth = await createDraft({ eventDate: new Date('2032-03-31T21:00:00.000Z') });
      const find = async (startDate: string, endDate: string) => {
        const query = Object.assign(new BookingFilterDto(), { startDate, endDate });
        const listed = await inTenant(() => bookings.findAll(query, admin));
        const paged = await inTenant(() => bookings.findAllCursor(query as BookingCursorFilterDto, admin));
        expect(paged.data.map((row) => row.id)).toEqual(listed.map((row) => row.id));
        return listed.map((row) => row.id);
      };

      expect(await find('2032-03-01', '2032-03-31')).toEqual([lateOnTheLastDay.id]);
      expect(await find('2032-03-31', '2032-03-31')).toEqual([lateOnTheLastDay.id]);
      expect(await find('2032-04-01', '2032-04-01')).toEqual([firstOfNextMonth.id]);
      expect(await find('2032-03-31T20:00:00.000Z', '2032-03-31T21:00:00.000Z')).toHaveLength(2);

      await dataSource.query(`INSERT INTO tasks (tenant_id, booking_id, due_date) VALUES ($1, $2, $3)`, [
        tenantId,
        lateOnTheLastDay.id,
        '2032-03-31T20:30:00.000Z',
      ]);
      const taskFilter = Object.assign(new TaskFilterDto(), { dueDateStart: '2032-03-31', dueDateEnd: '2032-03-31' });
      expect((await inTenant(() => tasks.findAllWithFilters(taskFilter))).data).toHaveLength(1);
    });

    it('pages through rows created in the same millisecond without skipping or repeating any', async () => {
      const { booking } = await createConfirmed();
      await dataSource.query('DELETE FROM tasks');
      const createdAt = ['456789', '456789', '456789', '456123', '456999', '456001', '455999', '457000'];
      for (const micros of createdAt) {
        await dataSource.query(`INSERT INTO tasks (tenant_id, booking_id, created_at) VALUES ($1, $2, $3)`, [
          tenantId,
          booking.id,
          `2032-01-01T00:00:00.${micros}Z`,
        ]);
      }

      const seen: string[] = [];
      let cursor: string | undefined;
      do {
        const page = await inTenant(() => tasks.findAllCursor({ limit: 2, cursor } as never));
        seen.push(...page.data.map((row) => row.id));
        cursor = page.nextCursor ?? undefined;
      } while (cursor && seen.length < 20);

      const expected: Array<{ id: string }> = await dataSource.query(
        'SELECT id FROM tasks ORDER BY created_at DESC, id DESC',
      );
      expect(seen).toEqual(expected.map((row) => row.id));
    });

    it('fills every column of the task, booking and client exports', async () => {
      const { booking, task } = await createConfirmed({ eventDate: new Date('2032-03-07T22:00:00.000Z') });
      let rows: unknown[] = [];
      const exportService = {
        streamFromStream: async (
          _res: unknown,
          raw: AsyncIterable<unknown>,
          _name: string,
          _fields: string[],
          map: (row: unknown) => unknown,
        ) => {
          rows = [];
          for await (const row of raw) rows.push(map(row));
        },
      } as never;
      const clients = new ClientsService(
        new ClientRepository(dataSource.getRepository(Client)),
        {} as never,
        {} as never,
        exportService,
        {} as never,
        dataSource,
      );
      const bookingExport = new BookingExportService(
        new BookingRepository(dataSource.getRepository(Booking)),
        clients,
        exportService,
        dataSource,
      );
      const taskExport = new TasksExportService(new TaskRepository(dataSource.getRepository(Task)), exportService);

      await inTenant(() => taskExport.exportToCSV({} as never));
      expect(rows).toEqual([
        expect.objectContaining({
          id: task.id,
          bookingId: booking.id,
          dueDate: booking.eventDate.toISOString(),
          commissionSnapshot: '50.00',
          createdAt: task.createdAt.toISOString(),
        }),
      ]);

      await inTenant(() => bookingExport.exportBookingsToCSV({} as never));
      expect(rows).toEqual([
        expect.objectContaining({
          id: booking.id,
          eventDate: booking.eventDate.toISOString(),
          eventDay: 'الاثنين',
          package: 'Wedding',
          totalPrice: 1000,
          remainingBalance: 1000,
          createdAt: booking.createdAt.toISOString(),
        }),
      ]);

      const clientRow = expect.objectContaining({ id: client.id, bookingCount: 1, createdAt: client.createdAt });
      await inTenant(() => bookingExport.exportClientsToCSV({} as never));
      expect(rows).toEqual([clientRow]);
      await inTenant(() => clients.exportToCSV({} as never));
      expect(rows).toEqual([clientRow]);
    });
  });
});
