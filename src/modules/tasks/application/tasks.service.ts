import { BadRequestException, ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { EventBus } from '@nestjs/cqrs';
import { parseISO, isValid } from 'date-fns';
import type { Response } from 'express';
import { DataSource, EntityManager, SelectQueryBuilder } from 'typeorm';
import { CursorPaginationDto } from '../../../common/dto/cursor-pagination.dto';
import { createPaginatedResponse, PaginatedResponseDto } from '../../../common/dto/paginated-response.dto';
import { CombinedPaginationDto } from '../../../common/dto/combined-pagination.dto';
import { OutboxEvent } from '../../../common/entities/outbox-event.entity';
import { TenantContextService } from '../../../common/services/tenant-context.service';
import { CursorPaginationHelper } from '../../../common/utils/cursor-pagination.helper';
import { applyIlikeSearch } from '../../../common/utils/ilike-escape.util';
import { MathUtils } from '../../../common/utils/math.utils';
import { TenantScopedManager } from '../../../common/utils/tenant-scoped-manager';
import { AuditService } from '../../audit/application/audit.service';
import { BookingStatus } from '../../bookings/domain/enums/booking-status.enum';
import { endOfDateOnlyExclusive, isDateOnly } from '../../bookings/domain/utils/booking-date-policy.util';
import { getTenantTimeZone } from '../../bookings/domain/utils/booking-schedule.helper';
import { startOfDayInZone } from '../../finance/domain/helpers/calendar-date.util';
import { WALLET_PORT, type WalletPort } from '../../finance/application/ports/wallet.port';
import { User } from '../../users/domain/entities/user.entity';
import { Role } from '../../users/domain/enums/role.enum';
import { CompleteTaskResponseDto, TaskFilterDto, UpdateTaskDto } from '../api/dto';
import { TaskAssignee } from '../domain/entities/task-assignee.entity';
import { Task } from '../domain/entities/task.entity';
import { TaskStatus } from '../domain/enums/task-status.enum';
import { TaskCompletedEvent } from '../domain/events/task-completed.event';
import { getCommissionHolders, getCreditedPending } from '../domain/helpers/pending-commission.helper';
import { findTaskWithLock, isFieldStaffAssignedToTask } from '../domain/helpers/task-lock.helper';
import { TasksExportService } from './tasks-export.service';

import { TaskAssigneeRepository } from '../infrastructure/task-assignee.repository';
import { TaskRepository } from '../infrastructure/task.repository';

@Injectable()
export class TasksService {
  private readonly tenantTx: TenantScopedManager;

  private static readonly MAX_LIST_LIMIT = 100;
  private static readonly DEFAULT_LIST_LIMIT = 100;

  constructor(
    private readonly taskRepository: TaskRepository,
    @Inject(WALLET_PORT) private readonly walletService: WalletPort,
    private readonly auditService: AuditService,
    private readonly dataSource: DataSource,
    private readonly eventBus: EventBus,
    private readonly tasksExportService: TasksExportService,
    _taskAssigneeRepository: TaskAssigneeRepository,
  ) {
    this.tenantTx = new TenantScopedManager(dataSource, eventBus);
  }

  async findAll(query: CombinedPaginationDto = new CombinedPaginationDto()): Promise<Task[]> {
    const tenantId = TenantContextService.getTenantIdOrThrow();
    const qb = this.createTaskBaseQuery(tenantId);

    qb.orderBy('task.createdAt', 'DESC').skip(query.getSkip()).take(query.getTake());

    return qb.getMany();
  }

  async findAllWithFilters(filter: TaskFilterDto): Promise<PaginatedResponseDto<Task>> {
    const tenantId = TenantContextService.getTenantIdOrThrow();
    const qb = this.createTaskBaseQuery(tenantId);

    // Apply filters
    this.applyTaskFilters(qb, filter, await this.getFilterTimeZone(filter, tenantId));

    // Get total count
    const total = await qb.getCount();

    // Apply pagination
    qb.skip(filter.getSkip()).take(filter.getTake());

    // Order by
    qb.orderBy('task.dueDate', 'ASC').addOrderBy('task.createdAt', 'DESC');

    const data = await qb.getMany();

    return createPaginatedResponse(data, total, filter.page || 1, filter.getTake());
  }

  async findAllWithFiltersCursor(filter: TaskFilterDto): Promise<{ data: Task[]; nextCursor: string | null }> {
    const tenantId = TenantContextService.getTenantIdOrThrow();
    const qb = this.createTaskBaseQuery(tenantId);

    const timeZone = await this.getFilterTimeZone(filter, tenantId);

    // Apply cursor pagination with filters
    return CursorPaginationHelper.paginate(qb, {
      cursor: filter.cursor,
      limit: filter.limit,
      alias: 'task',
      filters: (qb) => this.applyTaskFilters(qb, filter, timeZone),
    });
  }

  /** Only bare dates depend on the tenant's timezone. */
  private async getFilterTimeZone(filter: TaskFilterDto, tenantId: string): Promise<string> {
    const hasDateOnly = [filter.dueDateStart, filter.dueDateEnd].some((value) => !!value && isDateOnly(value));
    return hasDateOnly ? getTenantTimeZone(this.dataSource.manager, tenantId) : 'UTC';
  }

  private applyTaskFilters(qb: SelectQueryBuilder<Task>, filter: TaskFilterDto, timeZone: string): void {
    if (filter.status) {
      qb.andWhere('task.status = :status', { status: filter.status });
    }

    if (filter.assignedUserId) {
      qb.andWhere('task.assignedUserId = :assignedUserId', { assignedUserId: filter.assignedUserId });
    }

    if (filter.unassigned !== undefined) {
      qb.andWhere(filter.unassigned ? 'task.assignedUserId IS NULL' : 'task.assignedUserId IS NOT NULL');
    }

    if (filter.bookingId) {
      qb.andWhere('task.bookingId = :bookingId', { bookingId: filter.bookingId });
    }

    if (filter.processingTypeId) {
      qb.andWhere('task.processingTypeId = :processingTypeId', { processingTypeId: filter.processingTypeId });
    }

    if (filter.dueDateStart) {
      qb.andWhere('task.dueDate >= :start', { start: this.parseFilterDate(filter.dueDateStart, timeZone) });
    }

    if (filter.dueDateEnd) {
      const end = this.parseFilterDate(filter.dueDateEnd, timeZone);
      if (isDateOnly(filter.dueDateEnd)) {
        // A bare end date includes that whole day.
        qb.andWhere('task.dueDate < :end', { end: endOfDateOnlyExclusive(filter.dueDateEnd, timeZone) });
      } else {
        qb.andWhere('task.dueDate <= :end', { end });
      }
    }

    if (filter.search) {
      applyIlikeSearch(qb, ['task.notes', 'processingType.name', 'client.name'], filter.search, {
        related: [
          // On single lines: TypeORM does not map `task.tenantId` to its column before a line break.
          (match) =>
            [
              'EXISTS (SELECT 1 FROM users su',
              'LEFT JOIN profiles sp ON sp.user_id = su.id AND sp.tenant_id = su.tenant_id AND sp.deleted_at IS NULL',
              'WHERE su.tenant_id = task.tenantId AND (su.id = task.assignedUserId OR su.id IN',
              '(SELECT sa.user_id FROM task_assignees sa WHERE sa.task_id = task.id AND sa.tenant_id = task.tenantId))',
              `AND ${match(['su.email', "CONCAT_WS(' ', sp.first_name, sp.last_name)"])})`,
            ].join(' '),
        ],
      });
    }
  }

  async findAllCursor(query: CursorPaginationDto): Promise<{ data: Task[]; nextCursor: string | null }> {
    const tenantId = TenantContextService.getTenantIdOrThrow();

    const qb = this.createTaskBaseQuery(tenantId);

    return CursorPaginationHelper.paginate(qb, {
      cursor: query.cursor,
      limit: query.limit,
      alias: 'task',
    });
  }

  async findOne(id: string, user?: User): Promise<Task> {
    const tenantId = TenantContextService.getTenantIdOrThrow();

    // RBAC: FIELD_STAFF can only read tasks they are assigned to
    if (user?.role === Role.FIELD_STAFF) {
      const qb = this.createTaskBaseQuery(tenantId).andWhere('task.id = :id', { id });
      this.applyFieldStaffFilter(qb, user.id);
      const task = await qb.getOne();
      if (!task) {
        throw new NotFoundException({
          code: 'tasks.not_found_by_id',
          args: { id },
        });
      }
      return task;
    }

    const task = await this.taskRepository.findOne({
      where: { id, tenantId },
      relations: ['booking', 'booking.client', 'processingType', 'assignedUser'],
    });
    if (!task) {
      throw new NotFoundException({
        code: 'tasks.not_found_by_id',
        args: { id },
      });
    }
    return task;
  }

  async findByBooking(bookingId: string, user?: User, limit = 100): Promise<Task[]> {
    const tenantId = TenantContextService.getTenantIdOrThrow();
    const take = this.normalizeListLimit(limit);

    // RBAC: FIELD_STAFF only see tasks they are assigned to for this booking
    if (user?.role === Role.FIELD_STAFF) {
      const qb = this.createTaskBaseQuery(tenantId).andWhere('task.bookingId = :bookingId', { bookingId }).take(take);
      this.applyFieldStaffFilter(qb, user.id);
      return qb.getMany();
    }

    return this.taskRepository.find({
      where: { bookingId, tenantId },
      relations: ['processingType', 'assignedUser', 'booking', 'booking.client'],
      take,
    });
  }

  async findByUser(userId: string, limit = 100): Promise<Task[]> {
    const tenantId = TenantContextService.getTenantIdOrThrow();
    const take = this.normalizeListLimit(limit);
    return this.taskRepository.find({
      where: { assignedUserId: userId, tenantId },
      relations: ['booking', 'booking.client', 'processingType'],
      order: { dueDate: 'ASC' },
      take,
    });
  }

  private normalizeListLimit(limit: number | undefined): number {
    const candidate =
      typeof limit === 'number' && Number.isFinite(limit) ? Math.floor(limit) : TasksService.DEFAULT_LIST_LIMIT;
    return Math.max(1, Math.min(TasksService.MAX_LIST_LIMIT, candidate));
  }

  async exportToCSV(res: Response): Promise<void> {
    return this.tasksExportService.exportToCSV(res);
  }

  async update(id: string, dto: UpdateTaskDto): Promise<Task> {
    const task = await this.findOne(id);

    // Validate parentId to prevent circular dependencies or self-reference
    if (dto.parentId !== undefined) {
      if (dto.parentId === id) {
        throw new BadRequestException('tasks.cannot_be_own_parent');
      }
      if (dto.parentId) {
        const parent = await this.taskRepository.findOne({
          where: { id: dto.parentId },
        });
        if (!parent) {
          throw new NotFoundException({
            code: 'tasks.parent_not_found',
            args: { id: dto.parentId },
          });
        }
      }
    }

    if (dto.assignedUserId !== undefined && dto.assignedUserId !== task.assignedUserId) {
      throw new BadRequestException('tasks.reassignment_use_assign');
    }

    // Guard against unauthorized status changes
    if ('status' in dto) {
      throw new BadRequestException('tasks.status_use_endpoints');
    }

    // Write only these columns: saving the whole entity could undo a status or assignee changed meanwhile.
    const changes: Partial<Pick<Task, 'dueDate' | 'notes' | 'parentId'>> = {};
    if (dto.dueDate !== undefined) changes.dueDate = dto.dueDate ? new Date(dto.dueDate) : null;
    if (dto.notes !== undefined) changes.notes = dto.notes;
    if (dto.parentId !== undefined) changes.parentId = dto.parentId;

    if (Object.keys(changes).length > 0) {
      await this.taskRepository.update({ id }, changes);
    }
    return this.findOne(id);
  }

  async startTask(id: string, user: User): Promise<Task> {
    const tenantId = TenantContextService.getTenantIdOrThrow();
    const task = await this.findOne(id, user);

    this.assertCanUpdateTaskStatus(user, task);

    await this.tenantTx.run(async (manager) => {
      const lockedTask = await findTaskWithLock(manager, id, tenantId, []);
      if (lockedTask.status !== TaskStatus.PENDING) {
        throw new BadRequestException({
          code: 'tasks.cannot_start_status',
          args: { status: lockedTask.status },
        });
      }
      await manager.update(Task, { id, tenantId }, { status: TaskStatus.IN_PROGRESS });
    });
    task.status = TaskStatus.IN_PROGRESS;

    await this.auditService.log({
      action: 'STATUS_CHANGE',
      entityName: 'Task',
      entityId: task.id,
      oldValues: { status: TaskStatus.PENDING },
      newValues: { status: TaskStatus.IN_PROGRESS },
    });

    return task;
  }

  /**
   * WORKFLOW 2: Task Completion
   * Transactional steps:
   * 1. Acquire pessimistic lock on task
   * 2. Update task status to COMPLETED
   * 3. Set completed_at timestamp
   * 4. Move each assignee's commission from pending to payable, exactly once
   * 5. Rollback all on failure
   */
  async completeTask(id: string, user: User): Promise<CompleteTaskResponseDto> {
    const tenantId = TenantContextService.getTenantIdOrThrow();

    const result = await this.tenantTx.run(async (manager) => {
      // Step 1: Acquire pessimistic lock to prevent race conditions
      // Note: We MUST NOT include relations here because "FOR UPDATE" cannot be
      // applied to the nullable side of an outer join (which TypeORM uses for relations)
      const task = await findTaskWithLock(manager, id, tenantId);

      const taskAssignees = await manager.find(TaskAssignee, {
        where: { tenantId, taskId: task.id },
      });

      const canFieldStaffComplete =
        user.role !== Role.FIELD_STAFF || isFieldStaffAssignedToTask(user.id, task, taskAssignees);

      if (!canFieldStaffComplete) {
        throw new ForbiddenException('tasks.modify_forbidden');
      }

      if (user.role !== Role.FIELD_STAFF) {
        this.assertCanUpdateTaskStatus(user, task);
      }

      if (task.status === TaskStatus.COMPLETED) {
        throw new BadRequestException('tasks.already_completed');
      }

      if (task.booking?.status === BookingStatus.CANCELLED) {
        throw new BadRequestException('tasks.booking_cancelled');
      }

      // Step 2: Update task status to COMPLETED
      const oldStatus = task.status;
      task.status = TaskStatus.COMPLETED;
      task.completedAt = new Date();
      await manager.save(task);

      // Step 3: Move commission to payable balance
      if (taskAssignees.length === 0 && !task.assignedUserId) {
        throw new BadRequestException('tasks.complete_no_assignee');
      }
      const commissionAmount = await this.payCommission(manager, task, taskAssignees, tenantId);
      const walletUpdated = commissionAmount > 0;

      // Step 4: Audit Log
      await this.auditService.log({
        action: 'STATUS_CHANGE',
        entityName: 'Task',
        entityId: task.id,
        oldValues: { status: oldStatus },
        newValues: { status: TaskStatus.COMPLETED },
        notes: `Task completed. Commission of ${commissionAmount} accrued.`,
      });

      await this.saveTaskCompletedOutbox(manager, task, taskAssignees, tenantId, commissionAmount);

      return { task, commissionAmount, walletUpdated };
    });

    // Emit domain event (after commit)
    const userId = result.task.assignedUserId;
    if (userId) {
      this.eventBus.publish(
        new TaskCompletedEvent(
          result.task.id,
          tenantId || '',
          result.task.completedAt || new Date(),
          result.commissionAmount,
          userId,
        ),
      );
    }

    return {
      task: result.task,
      commissionAccrued: result.commissionAmount,
      walletUpdated: result.walletUpdated,
    };
  }

  /**
   * Moves commission from pending to payable for everyone who holds it and returns the total.
   * The part that was never credited as pending (tasks assigned before it was tracked) goes to payable directly.
   */
  private async payCommission(
    manager: EntityManager,
    task: Task,
    taskAssignees: TaskAssignee[],
    tenantId: string,
  ): Promise<number> {
    const holders = getCommissionHolders(task, taskAssignees).filter((holder) => holder.amount > 0);
    const credited = await getCreditedPending(
      manager,
      tenantId,
      new Map(holders.map((holder) => [holder.userId, holder.amount])),
      [task.id],
    );

    let total = 0;
    for (const holder of holders) {
      const pending = credited.get(holder.userId) ?? 0;
      // Next to task_assignees rows, `assigned_user_id` alone only earns what it was really credited.
      const owed = holder.isLegacy && taskAssignees.length > 0 ? pending : holder.amount;
      const uncredited = MathUtils.subtract(owed, pending);

      if (pending > 0) {
        await this.walletService.moveToPayable(manager, holder.userId, pending);
      }
      if (uncredited > 0) {
        await this.walletService.addToPayableBalance(manager, holder.userId, uncredited);
      }
      total = MathUtils.add(total, owed);
    }
    return total;
  }

  private assertCanUpdateTaskStatus(user: User, task: Task): void {
    if (!user) {
      throw new ForbiddenException('common.user_context_required');
    }

    if (user.role === Role.ADMIN || user.role === Role.OPS_MANAGER) {
      return;
    }

    if (user.role === Role.FIELD_STAFF) {
      if (!task.assignedUserId) {
        throw new ForbiddenException('tasks.not_assigned');
      }
      if (task.assignedUserId !== user.id) {
        throw new ForbiddenException('tasks.modify_forbidden');
      }
      return;
    }

    throw new ForbiddenException('common.not_allowed');
  }

  private async saveTaskCompletedOutbox(
    manager: EntityManager,
    task: Task,
    taskAssignees: TaskAssignee[],
    tenantId: string,
    commissionAmount: number,
  ): Promise<void> {
    const assignedUserId = task.assignedUserId ?? taskAssignees[0]?.userId;
    if (!assignedUserId) {
      return;
    }

    const completedAt = task.completedAt ?? new Date();
    await manager.save(OutboxEvent, {
      aggregateId: task.id,
      aggregateType: 'Task',
      type: 'TaskCompletedEvent',
      tenantId,
      occurredAt: completedAt,
      payload: {
        taskId: task.id,
        tenantId,
        completedAt,
        commissionAccrued: commissionAmount,
        assignedUserId,
      },
    });
  }

  private createTaskBaseQuery(tenantId: string) {
    return this.taskRepository
      .createQueryBuilder('task')
      .leftJoinAndSelect('task.booking', 'booking', 'booking.tenantId = :tenantId', { tenantId })
      .leftJoinAndSelect('booking.client', 'client', 'client.tenantId = :tenantId', { tenantId })
      .leftJoinAndSelect('task.processingType', 'processingType', 'processingType.tenantId = :tenantId', { tenantId })
      .leftJoinAndSelect('task.assignedUser', 'assignedUser', 'assignedUser.tenantId = :tenantId', { tenantId })
      .andWhere('task.tenantId = :tenantId', { tenantId });
  }

  /**
   * Applies an RBAC filter so FIELD_STAFF can only see tasks where they are
   * explicitly assigned — either via the task_assignees join table or via the
   * legacy assigned_user_id column.
   */
  private applyFieldStaffFilter(qb: SelectQueryBuilder<Task>, userId: string): void {
    qb.andWhere(
      `(EXISTS (
        SELECT 1
        FROM task_assignees ta
        WHERE ta.task_id = task.id
          AND ta.tenant_id = task."tenant_id"
          AND ta.user_id = :userId
      ) OR task.assigned_user_id = :userId)`,
      { userId },
    );
  }

  private parseFilterDate(value: string, timeZone: string): Date {
    const date = parseISO(value);
    if (!isValid(date)) {
      throw new BadRequestException('tasks.invalid_due_date_filter');
    }
    return isDateOnly(value) ? startOfDayInZone(value, timeZone) : date;
  }
}
