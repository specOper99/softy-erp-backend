import type { EntityManager } from 'typeorm';
import { MathUtils } from '../../../../common/utils/math.utils';
import { TaskStatus } from '../../domain/enums/task-status.enum';
import type { TaskAssignee } from './task-assignee.entity';
import type { Task } from './task.entity';

export interface CommissionHolder {
  userId: string;
  amount: number;
  /** Assigned through `tasks.assigned_user_id` with no task_assignees row of their own. */
  isLegacy: boolean;
}

/** Everyone who earns commission on a task, in the order wallets are locked. */
export function getCommissionHolders(task: Task, assignees: TaskAssignee[]): CommissionHolder[] {
  const holders = assignees.map((assignee) => ({
    userId: assignee.userId,
    amount: MathUtils.round(Number(assignee.commissionSnapshot) || 0),
    isLegacy: false,
  }));
  if (task.assignedUserId && !assignees.some((assignee) => assignee.userId === task.assignedUserId)) {
    holders.push({
      userId: task.assignedUserId,
      amount: MathUtils.round(Number(task.commissionSnapshot) || 0),
      isLegacy: true,
    });
  }
  return holders.sort((a, b) => a.userId.localeCompare(b.userId));
}

/**
 * How much of each user's commission on `taskIds` is really in their pending balance.
 *
 * Tasks assigned before pending commission was tracked properly may never have been credited, and taking their
 * commission out anyway would either fail or eat what the user is owed for other tasks. So pending that the
 * user's other open tasks account for is left alone. Locks the wallets.
 */
export async function getCreditedPending(
  manager: EntityManager,
  tenantId: string,
  amountByUser: ReadonlyMap<string, number>,
  taskIds: string[],
): Promise<Map<string, number>> {
  const userIds = [...amountByUser.keys()];
  if (userIds.length === 0) {
    return new Map();
  }

  const wallets: Array<{ userId: string; pending: string }> = await manager.query(
    `SELECT user_id AS "userId", pending_balance AS pending
       FROM employee_wallets
      WHERE tenant_id = $1 AND user_id = ANY($2::uuid[])
      ORDER BY user_id
        FOR UPDATE`,
    [tenantId, userIds],
  );
  const otherOpenTasks: Array<{ userId: string; amount: string }> = await manager.query(
    `SELECT held.user_id AS "userId", SUM(held.amount) AS amount
       FROM (
         SELECT ta.user_id, ta.commission_snapshot AS amount
           FROM task_assignees ta
           INNER JOIN tasks t ON t.id = ta.task_id AND t.tenant_id = ta.tenant_id
          WHERE ta.tenant_id = $1 AND ta.user_id = ANY($2::uuid[]) AND ta.task_id <> ALL($3::uuid[])
            AND t.deleted_at IS NULL AND t.status::text = ANY($4::text[])
         UNION ALL
         SELECT t.assigned_user_id, t.commission_snapshot
           FROM tasks t
          WHERE t.tenant_id = $1 AND t.assigned_user_id = ANY($2::uuid[]) AND t.id <> ALL($3::uuid[])
            AND t.deleted_at IS NULL AND t.status::text = ANY($4::text[])
            AND NOT EXISTS (
              SELECT 1 FROM task_assignees ta
               WHERE ta.task_id = t.id AND ta.tenant_id = t.tenant_id AND ta.user_id = t.assigned_user_id
            )
       ) held
      GROUP BY held.user_id`,
    [tenantId, userIds, taskIds, [TaskStatus.PENDING, TaskStatus.IN_PROGRESS]],
  );

  const pendingByUser = new Map(wallets.map((row) => [row.userId, Number(row.pending) || 0]));
  const heldElsewhere = new Map(otherOpenTasks.map((row) => [row.userId, Number(row.amount) || 0]));
  return new Map(
    [...amountByUser].map(([userId, amount]) => {
      const spare = MathUtils.subtract(pendingByUser.get(userId) ?? 0, heldElsewhere.get(userId) ?? 0);
      return [userId, Math.min(amount, Math.max(0, spare))];
    }),
  );
}
