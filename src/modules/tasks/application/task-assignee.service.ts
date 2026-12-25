import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { EventBus } from '@nestjs/cqrs';
import { DataSource, EntityManager } from 'typeorm';
import { OutboxEvent } from '../../../common/entities/outbox-event.entity';
import { TenantContextService } from '../../../common/services/tenant-context.service';
import { MathUtils } from '../../../common/utils/math.utils';
import { TenantScopedManager } from '../../../common/utils/tenant-scoped-manager';
import { AuditService } from '../../audit/application/audit.service';
import { Booking } from '../../bookings/domain/entities/booking.entity';
import { BookingStatus } from '../../bookings/domain/enums/booking-status.enum';
import {
  findBusyUserIds,
  lockBookingSchedule,
  type LockedSchedule,
} from '../../bookings/domain/utils/booking-schedule.helper';
import { Client } from '../../clients/domain/entities/client.entity';
import { FINANCE_POSTING_PORT, type FinancePostingPort } from '../../finance/application/ports/finance-posting.port';
import { User } from '../../users/domain/entities/user.entity';
import { Role } from '../../users/domain/enums/role.enum';
import { AddTaskAssigneeDto, AssignTaskDto, UpdateTaskAssigneeDto } from '../api/dto';
import { TaskAssignee } from '../domain/entities/task-assignee.entity';
import { Task } from '../domain/entities/task.entity';
import { TaskAssigneeRole } from '../domain/enums/task-assignee-role.enum';
import { TaskStatus } from '../domain/enums/task-status.enum';
import { TaskAssignedEvent } from '../domain/events/task-assigned.event';
import { getCommissionHolders, getCreditedPending } from '../domain/helpers/pending-commission.helper';
import { findTaskWithLock, isFieldStaffAssignedToTask } from '../domain/helpers/task-lock.helper';
import { TaskAssigneeRepository } from '../infrastructure/task-assignee.repository';
import { TaskRepository } from '../infrastructure/task.repository';

@Injectable()
export class TaskAssigneeService {
  private readonly tenantTx: TenantScopedManager;

  constructor(
    private readonly taskRepository: TaskRepository,
    private readonly taskAssigneeRepository: TaskAssigneeRepository,
    @Inject(FINANCE_POSTING_PORT) private readonly financeService: FinancePostingPort,
    private readonly auditService: AuditService,
    private readonly eventBus: EventBus,
    dataSource: DataSource,
  ) {
    this.tenantTx = new TenantScopedManager(dataSource, eventBus);
  }

  /**
   * Makes `dto.userId` the task's responsible person (its LEAD, when it has task_assignees rows).
   * Pending commission follows the person; assigning the same person again changes nothing.
   */
  async assignTask(id: string, dto: AssignTaskDto): Promise<Task> {
    const tenantId = TenantContextService.getTenantIdOrThrow();

    const result = await this.tenantTx.run(async (manager) => {
      const { task, schedule } = await this.lockTaskForAssignment(manager, id, tenantId);

      if (task.assignedUserId === dto.userId) {
        return { savedTask: task, eventToPublish: null };
      }

      const oldUserId = task.assignedUserId;
      const assignedUser = await this.getUserInTenant(manager, dto.userId, tenantId);
      const assignees = await manager.find(TaskAssignee, { where: { tenantId, taskId: id } });
      if (assignees.some((assignee) => assignee.userId === dto.userId)) {
        // Already on the task as an assistant: moving the lead's seat would leave them on it twice.
        throw new ConflictException('tasks.assignee_already_exists');
      }
      await this.assertStaffIsFree(manager, task, dto, schedule);

      const lead = assignees.find((assignee) => assignee.role === TaskAssigneeRole.LEAD);
      const legacyHolder = getCommissionHolders(task, assignees).find((holder) => holder.isLegacy);
      const commissionAmount = MathUtils.round(Number((lead ?? task).commissionSnapshot) || 0);

      if (lead) {
        await manager.update(TaskAssignee, { id: lead.id, tenantId }, { userId: dto.userId });
      } else if (assignees.length > 0) {
        await manager.save(
          manager.create(TaskAssignee, {
            tenantId,
            taskId: id,
            userId: dto.userId,
            role: TaskAssigneeRole.LEAD,
            commissionSnapshot: commissionAmount,
          }),
        );
      }

      if (lead && legacyHolder) {
        await this.movePendingCommission(manager, tenantId, id, legacyHolder, null);
      }
      await this.movePendingCommission(
        manager,
        tenantId,
        id,
        lead ? { userId: lead.userId, amount: commissionAmount } : (legacyHolder ?? null),
        { userId: dto.userId, amount: commissionAmount },
      );

      this.setAssignedUser(task, assignedUser.id, assignedUser);
      const savedTask = await manager.save(task);

      await this.logTaskAssignment(task, oldUserId, dto.userId, commissionAmount);
      const eventToPublish = await this.writeAssignedOutbox(
        manager,
        savedTask,
        assignedUser,
        commissionAmount,
        tenantId,
      );

      return { savedTask, eventToPublish };
    });

    if (result.eventToPublish) {
      this.eventBus.publish(result.eventToPublish);
    }

    return result.savedTask;
  }

  async addTaskAssignee(id: string, dto: AddTaskAssigneeDto): Promise<TaskAssignee> {
    const tenantId = TenantContextService.getTenantIdOrThrow();

    const result = await this.tenantTx.run(async (manager) => {
      const { task, schedule } = await this.lockTaskForAssignment(manager, id, tenantId);
      const assignedUser = await this.getUserInTenant(manager, dto.userId, tenantId);

      const commissionAmount = MathUtils.round(Number(dto.commissionSnapshot ?? task.commissionSnapshot) || 0);
      if (commissionAmount <= 0) {
        throw new BadRequestException('tasks.commission_snapshot_positive');
      }

      // Someone already responsible for the task stays responsible unless told otherwise.
      const role =
        dto.role ?? (task.assignedUserId === dto.userId ? TaskAssigneeRole.LEAD : TaskAssigneeRole.ASSISTANT);

      await this.assertStaffIsFree(manager, task, dto, schedule);
      const replacedCommission = await this.giveLegacyAssigneeARow(manager, task, dto.userId, tenantId);

      if (role === TaskAssigneeRole.LEAD) {
        await manager
          .createQueryBuilder()
          .update(TaskAssignee)
          .set({ role: TaskAssigneeRole.ASSISTANT })
          .where('tenant_id = :tenantId', { tenantId })
          .andWhere('task_id = :taskId', { taskId: id })
          .andWhere('role = :leadRole', { leadRole: TaskAssigneeRole.LEAD })
          .andWhere('user_id != :userId', { userId: dto.userId })
          .execute();
      }

      const assignee = manager.create(TaskAssignee, {
        tenantId,
        taskId: id,
        userId: dto.userId,
        role,
        commissionSnapshot: commissionAmount,
      });

      let savedAssignee: TaskAssignee;
      try {
        savedAssignee = await manager.save(assignee);
      } catch (error) {
        if ((error as { code?: string })?.code === '23505') {
          throw new ConflictException('tasks.assignee_already_exists');
        }
        throw error;
      }

      await this.movePendingCommission(
        manager,
        tenantId,
        id,
        { userId: dto.userId, amount: replacedCommission },
        { userId: dto.userId, amount: commissionAmount },
      );
      await this.syncLegacyAssignedUserIdWithLead(manager, task, tenantId);

      const eventToPublish = await this.writeAssignedOutbox(manager, task, assignedUser, commissionAmount, tenantId);

      return { savedAssignee, eventToPublish };
    });

    if (result.eventToPublish) {
      this.eventBus.publish(result.eventToPublish);
    }

    return result.savedAssignee;
  }

  async updateTaskAssignee(id: string, userId: string, dto: UpdateTaskAssigneeDto): Promise<TaskAssignee> {
    const tenantId = TenantContextService.getTenantIdOrThrow();

    return this.tenantTx.run(async (manager) => {
      const task = await findTaskWithLock(manager, id, tenantId);
      this.assertTaskIsOpen(task);

      const assignee = await manager.findOne(TaskAssignee, {
        where: { tenantId, taskId: id, userId },
        lock: { mode: 'pessimistic_write' },
      });

      if (!assignee) {
        throw new NotFoundException({
          code: 'tasks.assignee_not_found_for_user',
          args: { userId },
        });
      }

      await this.giveLegacyAssigneeARow(manager, task, userId, tenantId);

      if (dto.role === TaskAssigneeRole.LEAD) {
        await manager.update(
          TaskAssignee,
          { tenantId, taskId: id, role: TaskAssigneeRole.LEAD },
          { role: TaskAssigneeRole.ASSISTANT },
        );
      }

      assignee.role = dto.role;
      const updated = await manager.save(assignee);

      await this.syncLegacyAssignedUserIdWithLead(manager, task, tenantId);

      return updated;
    });
  }

  async removeTaskAssignee(id: string, userId: string): Promise<void> {
    const tenantId = TenantContextService.getTenantIdOrThrow();

    await this.tenantTx.run(async (manager) => {
      const task = await findTaskWithLock(manager, id, tenantId);
      this.assertTaskIsOpen(task);

      const assignee = await manager.findOne(TaskAssignee, {
        where: { tenantId, taskId: id, userId },
        lock: { mode: 'pessimistic_write' },
      });

      if (!assignee) {
        throw new NotFoundException({
          code: 'tasks.assignee_not_found_for_user',
          args: { userId },
        });
      }

      const commissionAmount = MathUtils.round(Number(assignee.commissionSnapshot) || 0);

      await manager.delete(TaskAssignee, { tenantId, taskId: id, userId });
      await this.movePendingCommission(manager, tenantId, id, { userId, amount: commissionAmount }, null);
      await this.syncLegacyAssignedUserIdWithLead(manager, task, tenantId);
    });
  }

  async listTaskAssignees(id: string, user: User): Promise<TaskAssignee[]> {
    const tenantId = TenantContextService.getTenantIdOrThrow();

    const task = await this.taskRepository.findOne({ where: { id, tenantId } });
    if (!task) {
      throw new NotFoundException({
        code: 'tasks.not_found_by_id',
        args: { id },
      });
    }

    const assignees = await this.taskAssigneeRepository.find({
      where: { tenantId, taskId: id },
      relations: ['user'],
      order: { createdAt: 'ASC' },
    });

    if (user.role === Role.FIELD_STAFF && !isFieldStaffAssignedToTask(user.id, task, assignees)) {
      throw new ForbiddenException('tasks.assignees_forbidden');
    }

    return assignees;
  }

  /** Locks the booking, the schedule days it covers and then the task, so bookings and tasks lock in one order. */
  private async lockTaskForAssignment(
    manager: EntityManager,
    id: string,
    tenantId: string,
  ): Promise<{ task: Task; schedule: LockedSchedule | null }> {
    const peek = await manager.findOne(Task, { where: { id, tenantId }, select: { id: true, bookingId: true } });
    if (!peek) {
      throw new NotFoundException({
        code: 'tasks.not_found_by_id',
        args: { id },
      });
    }

    const booking = await manager.findOne(Booking, {
      where: { id: peek.bookingId, tenantId },
      lock: { mode: 'pessimistic_write' },
    });
    let schedule: LockedSchedule | null = null;
    if (booking?.status === BookingStatus.CONFIRMED && booking.startTime && booking.durationMinutes > 0) {
      const { eventDate, startTime, durationMinutes } = booking;
      schedule = await lockBookingSchedule(manager, tenantId, { eventDate, startTime, durationMinutes });
    }

    const task = await findTaskWithLock(manager, id, tenantId);
    this.assertTaskIsOpen(task);
    return { task, schedule };
  }

  private assertTaskIsOpen(task: Task): void {
    if (task.status !== TaskStatus.PENDING && task.status !== TaskStatus.IN_PROGRESS) {
      throw new BadRequestException({
        code: 'tasks.cannot_change_assignment_status',
        args: { status: task.status },
      });
    }
  }

  private async assertStaffIsFree(
    manager: EntityManager,
    task: Task,
    dto: { userId: string; skipAvailabilityCheck?: boolean },
    schedule: LockedSchedule | null,
  ): Promise<void> {
    if (dto.skipAvailabilityCheck || !schedule) {
      return;
    }

    const busy = await findBusyUserIds(manager, task.tenantId, {
      userIds: [dto.userId],
      ...schedule,
      excludeBookingId: task.bookingId,
    });
    if (busy.size > 0) {
      throw new ConflictException('tasks.staff_time_conflict');
    }
  }

  /**
   * Once a task has task_assignees rows they decide who is paid, so an assignee known only from
   * `tasks.assigned_user_id` needs one too, or adding a colleague would drop them.
   * @returns the commission `addedUserId` already held that way, which their new row replaces
   */
  private async giveLegacyAssigneeARow(
    manager: EntityManager,
    task: Task,
    addedUserId: string,
    tenantId: string,
  ): Promise<number> {
    const assignees = await manager.find(TaskAssignee, { where: { tenantId, taskId: task.id } });
    const legacyHolder = getCommissionHolders(task, assignees).find((holder) => holder.isLegacy);
    if (!legacyHolder) {
      return 0;
    }
    if (legacyHolder.userId === addedUserId) {
      return legacyHolder.amount;
    }

    const hasLead = assignees.some((assignee) => assignee.role === TaskAssigneeRole.LEAD);
    await manager.save(
      manager.create(TaskAssignee, {
        tenantId,
        taskId: task.id,
        userId: legacyHolder.userId,
        role: hasLead ? TaskAssigneeRole.ASSISTANT : TaskAssigneeRole.LEAD,
        commissionSnapshot: legacyHolder.amount,
      }),
    );
    return 0;
  }

  /** Takes back what `from` was really credited for this task and credits `to` in full. */
  private async movePendingCommission(
    manager: EntityManager,
    tenantId: string,
    taskId: string,
    from: { userId: string; amount: number } | null,
    to: { userId: string; amount: number } | null,
  ): Promise<void> {
    const amounts = new Map<string, number>();
    if (to) amounts.set(to.userId, 0);
    if (from && from.amount > 0) amounts.set(from.userId, from.amount);
    const credited = await getCreditedPending(manager, tenantId, amounts, [taskId]);
    const takenBack = (from && credited.get(from.userId)) ?? 0;

    if (from && to && takenBack === to.amount && from.userId !== to.userId) {
      await this.financeService.transferPendingCommission(manager, from.userId, to.userId, to.amount);
      return;
    }
    if (from && takenBack > 0) {
      await this.financeService.transferPendingCommission(manager, from.userId, undefined, takenBack);
    }
    if (to) {
      await this.financeService.transferPendingCommission(manager, null, to.userId, to.amount);
    }
  }

  private setAssignedUser(task: Task, userId: string | null, user: User | null | undefined): void {
    task.assignedUserId = userId;
    // TypeORM persists the loaded relation in preference to the id column, so both have to change.
    if (user || !userId) {
      task.assignedUser = user ?? null;
    } else {
      delete (task as Partial<Task>).assignedUser;
    }
  }

  private async writeAssignedOutbox(
    manager: EntityManager,
    task: Task,
    assignedUser: User,
    commissionAmount: number,
    tenantId: string,
  ): Promise<TaskAssignedEvent | null> {
    await this.ensureClientLoaded(manager, task, tenantId);
    if (!task.processingType || !task.booking) {
      return null;
    }

    const clientName = task.booking.client?.name || 'Client';
    await manager.save(OutboxEvent, {
      aggregateId: task.id,
      aggregateType: 'Task',
      type: 'TaskAssignedEvent',
      tenantId,
      occurredAt: new Date(),
      payload: {
        taskId: task.id,
        tenantId,
        employeeName: assignedUser.email,
        employeeEmail: assignedUser.email,
        processingTypeName: task.processingType.name,
        clientName,
        eventDate: task.booking.eventDate,
        commission: commissionAmount,
      },
    });

    return new TaskAssignedEvent(
      task.id,
      tenantId,
      assignedUser.email,
      assignedUser.email,
      task.processingType.name,
      clientName,
      task.booking.eventDate,
      commissionAmount,
    );
  }

  private async getUserInTenant(manager: EntityManager, userId: string, tenantId: string): Promise<User> {
    const user = await manager.findOne(User, {
      where: { id: userId, tenantId },
    });
    if (!user) {
      throw new BadRequestException('hr.user_not_found_in_tenant');
    }
    return user;
  }

  private async logTaskAssignment(
    task: Task,
    oldUserId: string | null,
    newUserId: string | undefined,
    commissionAmount: number,
  ): Promise<void> {
    const isReassignment = oldUserId && oldUserId !== newUserId;
    const notes = isReassignment
      ? `Task reassigned from user ${oldUserId} to ${newUserId}. Commission reversed and re-credited: ${commissionAmount}`
      : `Task assigned to user ${newUserId}. Pending commission: ${commissionAmount}`;

    await this.auditService.log({
      action: 'UPDATE',
      entityName: 'Task',
      entityId: task.id,
      oldValues: { assignedUserId: oldUserId },
      newValues: { assignedUserId: task.assignedUserId },
      notes,
    });
  }

  private async ensureClientLoaded(manager: EntityManager, task: Task, tenantId: string): Promise<void> {
    if (task.booking && !task.booking.client) {
      const client = await manager.findOne(Client, {
        where: { id: task.booking.clientId, tenantId },
      });
      if (!client) {
        throw new NotFoundException({
          code: 'tasks.client_data_missing',
          args: { bookingId: task.bookingId },
        });
      }
      task.booking.client = client;
    }
  }

  private async syncLegacyAssignedUserIdWithLead(manager: EntityManager, task: Task, tenantId: string): Promise<void> {
    const leadAssignee = await manager.findOne(TaskAssignee, {
      where: { tenantId, taskId: task.id, role: TaskAssigneeRole.LEAD },
      order: { createdAt: 'ASC' },
      relations: ['user'],
    });

    const nextAssignedUserId = leadAssignee?.userId ?? null;
    if (task.assignedUserId !== nextAssignedUserId) {
      this.setAssignedUser(task, nextAssignedUserId, leadAssignee?.user);
      await manager.save(task);
    }
  }
}
