import { BadRequestException, ConflictException, Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { EventBus, type IEvent } from '@nestjs/cqrs';
import { differenceInCalendarDays } from 'date-fns';
import { DataSource, EntityManager } from 'typeorm';
import { AvailabilityCacheOwnerService } from '../../../common/cache/availability-cache-owner.service';
import { BUSINESS_CONSTANTS } from '../../../common/constants/business.constants';
import { OutboxEvent } from '../../../common/entities/outbox-event.entity';
import { TenantContextService } from '../../../common/services/tenant-context.service';
import { DomainEventsCollector } from '../../../common/utils/domain-events.collector';
import { toErrorMessage } from '../../../common/utils/error.util';
import { AuditPublisher } from '../../audit/application/audit.publisher';
import { FINANCE_POSTING_PORT, type FinancePostingPort } from '../../finance/application/ports/finance-posting.port';
import { TaskAssignee } from '../../tasks/domain/entities/task-assignee.entity';
import { Task } from '../../tasks/domain/entities/task.entity';
import { TimeEntry, TimeEntryStatus } from '../../tasks/domain/entities/time-entry.entity';
import { TaskStatus } from '../../tasks/domain/enums/task-status.enum';
import { User } from '../../users/domain/entities/user.entity';
import { CancelBookingDto, ConfirmBookingResponseDto, RescheduleBookingDto } from '../api/dto';
import { Booking } from '../domain/entities/booking.entity';
import { BookingStatus } from '../domain/enums/booking-status.enum';
import {
  assertAssignedStaffFree,
  lockBookingSchedule,
  parseBookingDate,
} from '../domain/utils/booking-schedule.helper';
import { BookingCancelledEvent } from '../domain/events/booking-cancelled.event';
import { BookingCompletedEvent } from '../domain/events/booking-completed.event';
import { BookingConfirmedEvent } from '../domain/events/booking-confirmed.event';
import { BookingCreatedEvent } from '../domain/events/booking-created.event';
import { BookingRescheduledEvent } from '../domain/events/booking-rescheduled.event';
import { BookingFinanceEffectsService } from './booking-finance-effects.service';
import { BookingStateMachineService } from './booking-state-machine.service';
import { BookingTaskSpawnService } from './booking-task-spawn.service';
import { StaffConflictService } from './staff-conflict.service';

@Injectable()
export class BookingWorkflowService {
  private readonly logger = new Logger(BookingWorkflowService.name);

  constructor(
    @Inject(FINANCE_POSTING_PORT) private readonly financeService: FinancePostingPort,
    private readonly financeEffects: BookingFinanceEffectsService,
    private readonly taskSpawn: BookingTaskSpawnService,
    private readonly auditService: AuditPublisher,
    private readonly dataSource: DataSource,
    private readonly eventBus: EventBus,
    private readonly stateMachine: BookingStateMachineService,
    private readonly staffConflictService: StaffConflictService,
    private readonly availabilityCacheOwner: AvailabilityCacheOwnerService,
  ) {}

  /**
   * WORKFLOW 1: Booking Confirmation
   * Transactional steps:
   * 1. Acquire pessimistic lock on booking
   * 2. Update booking status to CONFIRMED
   * 3. Generate Tasks from ServicePackage items (bulk insert)
   * 4. Create INCOME transaction in Finance
   * 5. Rollback all on failure
   */
  async confirmBooking(id: string, skipAvailabilityCheck = false): Promise<ConfirmBookingResponseDto> {
    const tenantId = TenantContextService.getTenantIdOrThrow();
    let eventToPublish: BookingConfirmedEvent | null = null;

    const result = await this.dataSource.transaction(async (manager) => {
      // Step 1: Acquire pessimistic lock to prevent race conditions
      const bookingLock = await manager.findOne(Booking, {
        where: { id, tenantId },
        lock: { mode: 'pessimistic_write' },
      });

      if (!bookingLock) {
        throw new NotFoundException('booking.not_found');
      }

      // Step 2: Fetch actual data with relations.
      const booking = await manager.findOne(Booking, {
        where: { id, tenantId },
        relations: ['client', 'servicePackage'],
      });

      if (!booking) {
        throw new NotFoundException('booking.not_found');
      }

      this.stateMachine.validateTransition(booking.status, BookingStatus.CONFIRMED);

      if (!booking.startTime) {
        throw new BadRequestException('booking.start_time_required_for_confirmation');
      }

      booking.durationMinutes = booking.servicePackage?.durationMinutes ?? booking.durationMinutes;

      if (booking.durationMinutes > 0) {
        // Locked even when the check is skipped, so other confirmations see this booking.
        await lockBookingSchedule(manager, tenantId, { ...booking, startTime: booking.startTime });
        if (!skipAvailabilityCheck) {
          await this.ensureNoStaffConflict({
            packageId: booking.packageId,
            eventDate: booking.eventDate,
            startTime: booking.startTime,
            durationMinutes: booking.durationMinutes,
            manager,
          });
        }
      }

      booking.status = BookingStatus.CONFIRMED;
      await manager.save(booking);

      // Step 3: Spawn tasks + finance deposit (extracted collaborators)
      const createdTasks = await this.taskSpawn.spawnTasksForConfirm(manager, booking, tenantId);
      const { depositTx, transactionId } = await this.financeEffects.applyConfirmDeposit(manager, booking);
      if (depositTx) {
        await manager.save(booking);
      }

      // Step 4: Audit Log
      await this.auditService.log({
        action: 'STATUS_CHANGE',
        entityName: 'Booking',
        entityId: booking.id,
        oldValues: { status: BookingStatus.DRAFT },
        newValues: { status: BookingStatus.CONFIRMED },
        notes: 'Booking confirmed, tasks generated and payment recorded.',
      });

      eventToPublish = new BookingConfirmedEvent(
        booking.id,
        booking.tenantId,
        booking.client?.email || '',
        booking.client?.name || 'Client',
        booking.servicePackage?.name || 'Service Package',
        Number(booking.totalPrice),
        booking.eventDate,
      );

      await manager.save(OutboxEvent, {
        aggregateId: booking.id,
        aggregateType: 'Booking',
        type: 'BookingConfirmedEvent',
        tenantId: booking.tenantId,
        occurredAt: new Date(),
        payload: {
          bookingId: booking.id,
          tenantId: booking.tenantId,
          clientEmail: booking.client?.email || '',
          clientName: booking.client?.name || 'Client',
          packageName: booking.servicePackage?.name || 'Service Package',
          totalPrice: Number(booking.totalPrice),
          eventDate: booking.eventDate,
        },
      });

      // Eventually-consistent invoice: outbox worker retries createInvoice (non-blocking confirm).
      await manager.save(OutboxEvent, {
        aggregateId: booking.id,
        aggregateType: 'Booking',
        type: 'InvoiceGenerationRequested',
        tenantId: booking.tenantId,
        occurredAt: new Date(),
        payload: {
          bookingId: booking.id,
          tenantId: booking.tenantId,
        },
      });

      return {
        booking,
        tasksCreated: createdTasks.length,
        transactionId,
        depositTx,
      };
    });

    // Notify after commit so events and caches never reflect rolled-back data.
    if (result.depositTx) {
      await this.financeService.notifyTransactionCreated(result.depositTx);
    }

    if (eventToPublish) {
      this.eventBus.publish(eventToPublish);
    }

    await this.invalidateAvailabilityCache(result.booking);

    return result;
  }
  /**
   * WORKFLOW 2: Booking Cancellation
   * Transactional steps:
   * 1. Validate transition
   * 2. Update status and cancellation details
   * 3. Audit log
   * 4. Publish BookingCancelledEvent
   */
  async cancelBooking(id: string, dto?: CancelBookingDto): Promise<Booking> {
    const tenantId = TenantContextService.getTenantIdOrThrow();
    let eventToPublish: BookingCancelledEvent | null = null;
    let walletEvents: IEvent[] = [];

    // Use a transaction for consistency
    const savedBooking = await this.dataSource.transaction(async (manager) => {
      const booking = await this.findLockedBookingWithClient(manager, id, tenantId);

      if (booking.status === BookingStatus.CANCELLED) {
        return { booking, reversalTx: null };
      }

      const bookingTasks = await this.cancelBookingTasksOrThrow(manager, booking.id, tenantId);

      await this.financeEffects.reverseTaskCommissions(manager, tenantId, bookingTasks);
      const reversalTx = await this.financeEffects.applyCancelReversal(manager, tenantId, booking);

      const oldStatus = booking.status;

      this.stateMachine.validateTransition(booking.status, BookingStatus.CANCELLED);

      booking.status = BookingStatus.CANCELLED;
      booking.cancelledAt = new Date();
      if (dto?.reason) {
        booking.cancellationReason = dto.reason;
      }
      const paidBeforeCancel = Number(booking.amountPaid || 0);
      // Clear paid balance after cancel reversal; ledger is source of economic truth.
      booking.amountPaid = 0;
      booking.paymentStatus = booking.derivePaymentStatus();

      const saved = await manager.save(booking);

      await this.financeEffects.cancelLinkedInvoice(manager, tenantId, booking.id);

      await this.auditService.log({
        action: 'STATUS_CHANGE',
        entityName: 'Booking',
        entityId: booking.id,
        oldValues: { status: oldStatus },
        newValues: { status: BookingStatus.CANCELLED },
      });

      eventToPublish = await this.writeCancelOutbox(manager, saved, booking.cancelledAt, dto?.reason, paidBeforeCancel);

      // Drain wallet events before the TypeORM TX callback releases the QueryRunner.
      walletEvents = DomainEventsCollector.drain(manager);

      return { booking: saved, reversalTx };
    });

    // Notify after commit so events and caches never reflect rolled-back data.
    if (savedBooking.reversalTx) {
      await this.financeService.notifyTransactionCreated(savedBooking.reversalTx);
    }

    for (const walletEvent of walletEvents) {
      this.eventBus.publish(walletEvent);
    }

    if (eventToPublish) {
      this.eventBus.publish(eventToPublish);
    }

    await this.invalidateAvailabilityCache(savedBooking.booking);

    return savedBooking.booking;
  }

  /**
   * WORKFLOW 3: Booking Completion
   * Transactional steps:
   * 1. Validate transition
   * 2. Check pending tasks
   * 3. Update status
   * 4. Audit log
   */
  async completeBooking(id: string): Promise<Booking> {
    const tenantId = TenantContextService.getTenantIdOrThrow();
    let eventToPublish: BookingCompletedEvent | null = null;

    const savedBooking = await this.dataSource.transaction(async (manager) => {
      const booking = await manager.findOne(Booking, {
        where: { id, tenantId },
        lock: { mode: 'pessimistic_write' },
      });

      if (!booking) {
        throw new NotFoundException('booking.not_found');
      }

      const oldStatus = booking.status;

      this.stateMachine.validateTransition(booking.status, BookingStatus.COMPLETED);

      // A booking confirmed without services has no tasks, so nothing is left to wait for.
      const tasksArray = await manager.find(Task, {
        where: { bookingId: booking.id, tenantId },
      });
      const pendingTasks = tasksArray.filter((t) => t.status !== TaskStatus.COMPLETED);
      if (pendingTasks.length > 0) {
        throw new BadRequestException('booking.pending_tasks_blocking');
      }

      booking.status = BookingStatus.COMPLETED;

      const savedBooking = await manager.save(booking);

      await this.auditService.log({
        action: 'STATUS_CHANGE',
        entityName: 'Booking',
        entityId: booking.id,
        oldValues: { status: oldStatus },
        newValues: { status: BookingStatus.COMPLETED },
      });

      eventToPublish = new BookingCompletedEvent(savedBooking.id, savedBooking.tenantId, new Date());

      await manager.save(OutboxEvent, {
        aggregateId: savedBooking.id,
        aggregateType: 'Booking',
        type: 'BookingCompletedEvent',
        tenantId: savedBooking.tenantId,
        occurredAt: new Date(),
        payload: {
          bookingId: savedBooking.id,
          tenantId: savedBooking.tenantId,
          completedAt: new Date().toISOString(),
        },
      });

      return savedBooking;
    });

    if (eventToPublish) {
      this.eventBus.publish(eventToPublish);
    }

    await this.invalidateAvailabilityCache(savedBooking);

    return savedBooking;
  }

  async rescheduleBooking(id: string, dto: RescheduleBookingDto, skipAvailabilityCheck = false): Promise<Booking> {
    const tenantId = TenantContextService.getTenantIdOrThrow();
    let eventToPublish: BookingRescheduledEvent | null = null;
    let previousDate: Date | null = null;

    const savedBooking = await this.dataSource.transaction(async (manager) => {
      const booking = await manager.findOne(Booking, {
        where: { id, tenantId },
        lock: { mode: 'pessimistic_write' },
      });

      if (!booking) {
        throw new NotFoundException('booking.not_found');
      }

      this.assertCanReschedule(booking);

      previousDate = new Date(booking.eventDate);
      const nextEventDate = await this.resolveRescheduleEventDate(manager, tenantId, dto);

      if (booking.packageId && booking.durationMinutes > 0) {
        const schedule = await lockBookingSchedule(manager, tenantId, {
          eventDate: nextEventDate,
          startTime: dto.startTime,
          durationMinutes: booking.durationMinutes,
        });
        if (!skipAvailabilityCheck) {
          await this.ensureNoStaffConflict({
            packageId: booking.packageId,
            eventDate: nextEventDate,
            startTime: dto.startTime,
            durationMinutes: booking.durationMinutes,
            excludeBookingId: booking.id,
            manager,
          });
          await assertAssignedStaffFree(manager, tenantId, booking.id, schedule);
        }
      }

      const bookingTasks = await this.shiftRescheduleTasksOrThrow(manager, booking.id, tenantId, nextEventDate);
      const staffEmails = await this.collectRescheduleStaffEmails(manager, bookingTasks, tenantId);

      booking.eventDate = nextEventDate;
      booking.startTime = dto.startTime;

      const saved = await manager.save(booking);

      eventToPublish = await this.writeRescheduleOutbox(manager, saved, tenantId, staffEmails);

      return saved;
    });

    if (eventToPublish) {
      this.eventBus.publish(eventToPublish);
    }

    await this.auditService.log({
      action: 'RESCHEDULE',
      entityName: 'Booking',
      entityId: id,
      oldValues: { eventDate: previousDate },
      newValues: { eventDate: savedBooking.eventDate },
    });

    if (previousDate) {
      await this.invalidateAvailabilityCache(savedBooking, previousDate);
    }

    return savedBooking;
  }

  async duplicateBooking(id: string): Promise<Booking> {
    const tenantId = TenantContextService.getTenantIdOrThrow();
    let eventToPublish: BookingCreatedEvent | null = null;

    const savedBooking = await this.dataSource.transaction(async (manager) => {
      const booking = await manager.findOne(Booking, {
        where: { id, tenantId },
        relations: ['client', 'servicePackage', 'processingTypes'],
      });

      if (!booking) {
        throw new NotFoundException('booking.not_found');
      }

      const newBooking = manager.create(Booking, {
        clientId: booking.clientId,
        eventDate: booking.eventDate,
        packageId: booking.packageId,
        startTime: booking.startTime,
        durationMinutes: booking.durationMinutes,
        notes: booking.notes ? `[Copy] ${booking.notes} ` : '[Copy]',
        totalPrice: booking.totalPrice,
        subTotal: booking.subTotal,
        discountAmount: booking.discountAmount,
        taxRate: booking.taxRate,
        taxAmount: booking.taxAmount,
        depositPercentage: booking.depositPercentage,
        depositAmount: booking.depositAmount,
        locationLink: booking.locationLink,
        processingTypes: booking.processingTypes,
        amountPaid: 0,
        refundAmount: 0,
        status: BookingStatus.DRAFT,
        tenantId,
      });

      const savedDuplicate = await manager.save(Booking, newBooking);

      await this.auditService.log({
        action: 'DUPLICATE',
        entityName: 'Booking',
        entityId: savedDuplicate.id,
        oldValues: { originalBookingId: id },
        newValues: { newBookingId: savedDuplicate.id },
      });

      const clientEmail = booking.client?.email || '';
      const clientName = booking.client?.name || '';
      const packageName = booking.servicePackage?.name || '';

      eventToPublish = new BookingCreatedEvent(
        savedDuplicate.id,
        tenantId,
        savedDuplicate.clientId,
        clientEmail,
        clientName,
        savedDuplicate.packageId,
        packageName,
        Number(savedDuplicate.totalPrice),
        null,
        savedDuplicate.eventDate,
        savedDuplicate.createdAt,
      );

      await manager.save(OutboxEvent, {
        aggregateId: savedDuplicate.id,
        aggregateType: 'Booking',
        type: 'BookingCreatedEvent',
        tenantId,
        occurredAt: savedDuplicate.createdAt,
        payload: {
          bookingId: savedDuplicate.id,
          tenantId,
          clientId: savedDuplicate.clientId,
          clientEmail,
          clientName,
          packageId: savedDuplicate.packageId,
          packageName,
          totalPrice: Number(savedDuplicate.totalPrice),
          assignedUserId: null,
          eventDate: savedDuplicate.eventDate,
          createdAt: savedDuplicate.createdAt,
        },
      });

      return savedDuplicate;
    });

    if (eventToPublish) {
      this.eventBus.publish(eventToPublish);
    }

    return savedBooking;
  }

  private async findLockedBookingWithClient(manager: EntityManager, id: string, tenantId: string): Promise<Booking> {
    const bookingLock = await manager.findOne(Booking, {
      where: { id, tenantId },
      lock: { mode: 'pessimistic_write' },
    });

    if (!bookingLock) {
      throw new NotFoundException('booking.not_found');
    }

    const booking = await manager.findOne(Booking, {
      where: { id, tenantId },
      relations: ['client'],
    });

    if (!booking) {
      throw new NotFoundException('booking.not_found');
    }

    return booking;
  }

  private async cancelBookingTasksOrThrow(
    manager: EntityManager,
    bookingId: string,
    tenantId: string,
  ): Promise<Task[]> {
    const bookingTasks = await manager.find(Task, {
      where: { bookingId, tenantId },
      order: { id: 'ASC' },
      lock: { mode: 'pessimistic_write' },
    });

    if (bookingTasks.some((task) => task.status === TaskStatus.COMPLETED)) {
      throw new BadRequestException('booking.cannot_cancel_with_completed_tasks');
    }

    if (bookingTasks.length > 0) {
      await manager.save(
        Task,
        bookingTasks.map((task) => ({ ...task, status: TaskStatus.CANCELLED })),
      );
    }

    return bookingTasks;
  }

  private async writeCancelOutbox(
    manager: EntityManager,
    saved: Booking,
    cancelledAt: Date | null | undefined,
    reason: string | undefined,
    paidBeforeCancel: number,
  ): Promise<BookingCancelledEvent> {
    const resolvedCancelledAt = cancelledAt ?? new Date();
    const daysBeforeEvent = differenceInCalendarDays(saved.eventDate, new Date());
    const event = new BookingCancelledEvent(
      saved.id,
      saved.tenantId,
      saved.client?.email || '',
      saved.client?.name || '',
      saved.eventDate,
      resolvedCancelledAt,
      daysBeforeEvent,
      reason || '',
      paidBeforeCancel,
      Number(saved.refundAmount || 0),
      0,
    );

    await manager.save(OutboxEvent, {
      aggregateId: saved.id,
      aggregateType: 'Booking',
      type: 'BookingCancelledEvent',
      tenantId: saved.tenantId,
      occurredAt: resolvedCancelledAt,
      payload: {
        bookingId: saved.id,
        tenantId: saved.tenantId,
        clientEmail: saved.client?.email || '',
        clientName: saved.client?.name || '',
        eventDate: saved.eventDate,
        cancelledAt: resolvedCancelledAt,
        daysBeforeEvent,
        cancellationReason: reason || '',
        amountPaid: paidBeforeCancel,
        refundAmount: Number(saved.refundAmount || 0),
        refundPercentage: 0,
      },
    });

    return event;
  }

  private assertCanReschedule(booking: Booking): void {
    if (booking.status !== BookingStatus.CONFIRMED) {
      throw new BadRequestException('booking.only_confirmed_can_be_rescheduled');
    }
  }

  private async resolveRescheduleEventDate(
    manager: EntityManager,
    tenantId: string,
    dto: RescheduleBookingDto,
  ): Promise<Date> {
    const nextEventDate = await parseBookingDate(manager, tenantId, dto.eventDate);
    const oneHourFromNow = new Date(Date.now() + BUSINESS_CONSTANTS.BOOKING.MIN_LEAD_TIME_MS);
    if (nextEventDate < oneHourFromNow) {
      throw new BadRequestException('booking.event_date_must_be_future');
    }
    return nextEventDate;
  }

  private async shiftRescheduleTasksOrThrow(
    manager: EntityManager,
    bookingId: string,
    tenantId: string,
    nextEventDate: Date,
  ): Promise<Task[]> {
    const bookingTasks = await manager.find(Task, {
      where: { bookingId, tenantId },
      order: { id: 'ASC' },
      lock: { mode: 'pessimistic_write' },
    });

    if (bookingTasks.some((task) => task.status === TaskStatus.IN_PROGRESS)) {
      throw new BadRequestException('booking.cannot_reschedule_with_in_progress_tasks');
    }

    if (bookingTasks.some((task) => task.status === TaskStatus.COMPLETED)) {
      throw new BadRequestException('booking.cannot_reschedule_with_completed_tasks');
    }

    const taskIds = bookingTasks.map((task) => task.id);

    if (taskIds.length > 0) {
      const activeTimeEntries = await manager.find(TimeEntry, {
        where: taskIds.map((taskId) => ({
          tenantId,
          taskId,
          status: TimeEntryStatus.RUNNING,
        })),
      });

      if (activeTimeEntries.length > 0) {
        throw new BadRequestException('booking.cannot_reschedule_with_active_time_entries');
      }

      await manager.save(
        Task,
        bookingTasks.map((task) => ({
          ...task,
          dueDate: nextEventDate,
        })),
      );
    }

    return bookingTasks;
  }

  private async collectRescheduleStaffEmails(
    manager: EntityManager,
    bookingTasks: Task[],
    tenantId: string,
  ): Promise<string[]> {
    const taskIds = bookingTasks.map((task) => task.id);
    const staffUserIds = new Set<string>();

    if (taskIds.length > 0) {
      const taskAssignees = await manager.find(TaskAssignee, {
        where: taskIds.map((taskId) => ({ tenantId, taskId })),
      });

      for (const assignee of taskAssignees) {
        staffUserIds.add(assignee.userId);
      }
    }

    for (const task of bookingTasks) {
      if (task.assignedUserId) {
        staffUserIds.add(task.assignedUserId);
      }
    }

    const notificationUsers =
      staffUserIds.size > 0
        ? await manager.find(User, {
            where: [...staffUserIds].map((staffUserId) => ({
              tenantId,
              id: staffUserId,
            })),
          })
        : [];

    return [...new Set(notificationUsers.map((user) => user.email).filter((email) => !!email))];
  }

  private async writeRescheduleOutbox(
    manager: EntityManager,
    saved: Booking,
    tenantId: string,
    staffEmails: string[],
  ): Promise<BookingRescheduledEvent> {
    const event = new BookingRescheduledEvent(saved.id, tenantId, saved.eventDate, saved.startTime, staffEmails);

    await manager.save(OutboxEvent, {
      aggregateId: saved.id,
      aggregateType: 'Booking',
      type: 'BookingRescheduledEvent',
      tenantId,
      occurredAt: new Date(),
      payload: {
        bookingId: saved.id,
        tenantId,
        eventDate: saved.eventDate,
        startTime: saved.startTime,
        staffEmails,
      },
    });

    return event;
  }

  private async ensureNoStaffConflict(input: {
    packageId: string;
    eventDate: Date;
    startTime: string;
    durationMinutes: number;
    excludeBookingId?: string;
    manager: EntityManager;
  }): Promise<void> {
    const availability = await this.staffConflictService.checkPackageStaffAvailability(input);

    if (availability.ok) {
      return;
    }

    throw new ConflictException({
      code: 'booking.staff_conflict',
      details: {
        requiredStaffCount: availability.requiredStaffCount,
        eligibleCount: availability.eligibleCount,
        busyCount: availability.busyCount,
        availableCount: availability.availableCount,
      },
    });
  }

  private async invalidateAvailabilityCache(booking: Booking, additionalDate?: Date): Promise<void> {
    if (!booking.packageId) {
      return;
    }

    const targetDates = [booking.eventDate, additionalDate].filter((value): value is Date => value instanceof Date);
    if (targetDates.length === 0) {
      return;
    }

    const uniqueDateStrings = [...new Set(targetDates.map((date) => date.toISOString().split('T')[0] ?? ''))].filter(
      (value) => value.length > 0,
    );

    for (const dateStr of uniqueDateStrings) {
      try {
        await this.availabilityCacheOwner.delAvailability(booking.tenantId, booking.packageId, dateStr);
      } catch (err) {
        const message = toErrorMessage(err);
        this.logger.warn(`Failed to invalidate availability cache: ${message}`);
      }
    }
  }
}
