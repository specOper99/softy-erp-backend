import { ConflictException } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import { calendarDateInZone, resolveTimeZone } from '../../../finance/domain/helpers/calendar-date.util';
import { AttendanceStatus } from '../../../hr/domain/entities/attendance.entity';
import { TaskAssignee } from '../../../tasks/domain/entities/task-assignee.entity';
import { Task } from '../../../tasks/domain/entities/task.entity';
import { BookingStatus } from '../../domain/enums/booking-status.enum';
import { isDateOnly, parseCanonicalBookingDateInput } from '../../domain/utils/booking-date-policy.util';
import { type BookingWindow, computeBookingWindow, windowsOverlap } from '../../domain/utils/booking-window.util';
import { Booking } from './booking.entity';

interface BusyAssignmentRecord {
  userId: string;
  eventDate: Date | string;
  startTime: string;
  durationMinutes: number | string;
}

export async function getTenantTimeZone(manager: EntityManager, tenantId: string): Promise<string> {
  const rows: Array<{ timezone: string | null }> = await manager.query('SELECT timezone FROM tenants WHERE id = $1', [
    tenantId,
  ]);
  return resolveTimeZone(rows[0]?.timezone);
}

/** A bare date is midnight in the tenant's timezone, which is only looked up when it matters. */
export async function parseBookingDate(manager: EntityManager, tenantId: string, input: string): Promise<Date> {
  return parseCanonicalBookingDateInput(
    input,
    isDateOnly(input) ? await getTenantTimeZone(manager, tenantId) : undefined,
  );
}

export interface LockedSchedule {
  window: BookingWindow;
  timeZone: string;
}

/**
 * Serialises everything that puts staff to work on the local days a booking covers, until the transaction ends.
 * Lock order: booking row, then schedule days, then task rows, then wallets.
 */
export async function lockBookingSchedule(
  manager: EntityManager,
  tenantId: string,
  booking: { eventDate: Date; startTime: string; durationMinutes: number },
): Promise<LockedSchedule> {
  const timeZone = await getTenantTimeZone(manager, tenantId);
  const window = computeBookingWindow(booking.eventDate, booking.startTime, booking.durationMinutes, timeZone);
  const lastInstant = window.end.getTime() - 1;
  const days = new Set<string>();
  // Half-day steps cannot jump over a local day, not even a 23-hour one.
  for (let at = window.start.getTime(); at < lastInstant; at += 12 * 60 * 60 * 1000) {
    days.add(calendarDateInZone(new Date(at), timeZone));
  }
  days.add(calendarDateInZone(new Date(lastInstant), timeZone));

  for (const day of [...days].sort()) {
    await manager.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
      `booking-schedule:${tenantId}:${day}`,
    ]);
  }
  return { window, timeZone };
}

/** Attendance that keeps somebody from working that day; the availability page shows the same people as away. */
const AWAY_STATUSES = [AttendanceStatus.LEAVE, AttendanceStatus.SICK, AttendanceStatus.ABSENT];

/** Which of `userIds` cannot work during `window`: on another CONFIRMED booking, or away on one of its days. */
export async function findBusyUserIds(
  manager: EntityManager,
  tenantId: string,
  params: { userIds: string[]; window: BookingWindow; timeZone: string; excludeBookingId?: string },
): Promise<Set<string>> {
  const { userIds, window, timeZone, excludeBookingId } = params;
  if (userIds.length === 0) {
    return new Set();
  }

  const assigneeQuery = manager
    .createQueryBuilder(TaskAssignee, 'taskAssignee')
    .innerJoin(Task, 'task', 'task.id = taskAssignee.taskId AND task.tenantId = taskAssignee.tenantId')
    .innerJoin(Booking, 'booking', 'booking.id = task.bookingId AND booking.tenantId = task.tenantId')
    .where('taskAssignee.tenantId = :tenantId', { tenantId })
    .andWhere('taskAssignee.userId IN (:...userIds)', { userIds })
    .select('taskAssignee.userId', 'userId');

  const legacyQuery = manager
    .createQueryBuilder(Task, 'task')
    .innerJoin(Booking, 'booking', 'booking.id = task.bookingId AND booking.tenantId = task.tenantId')
    .where('task.tenantId = :tenantId', { tenantId })
    .andWhere('task.assignedUserId IN (:...userIds)', { userIds })
    .select('task.assignedUserId', 'userId');

  const rows: BusyAssignmentRecord[] = [];
  // One after the other: inside a transaction both run on the same connection.
  for (const query of [assigneeQuery, legacyQuery]) {
    query
      .andWhere('task.deletedAt IS NULL')
      .andWhere('booking.deletedAt IS NULL')
      .andWhere('booking.status = :bookingStatus', { bookingStatus: BookingStatus.CONFIRMED })
      .andWhere('booking.startTime IS NOT NULL')
      .andWhere('booking.durationMinutes > 0')
      .addSelect('booking.eventDate', 'eventDate')
      .addSelect('booking.startTime', 'startTime')
      .addSelect('booking.durationMinutes', 'durationMinutes');
    if (excludeBookingId) {
      query.andWhere('booking.id != :excludeBookingId', { excludeBookingId });
    }
    rows.push(...(await query.getRawMany<BusyAssignmentRecord>()));
  }

  const away: Array<{ userId: string }> = await manager.query(
    `SELECT user_id AS "userId"
       FROM attendance
      WHERE tenant_id = $1 AND user_id = ANY($2) AND status::text = ANY($3) AND date BETWEEN $4 AND $5`,
    [
      tenantId,
      userIds,
      AWAY_STATUSES,
      calendarDateInZone(window.start, timeZone),
      calendarDateInZone(new Date(window.end.getTime() - 1), timeZone),
    ],
  );
  const busyUserIds = new Set(away.map((row) => row.userId));
  for (const row of rows) {
    const assignedWindow = computeBookingWindow(
      new Date(row.eventDate),
      row.startTime,
      Number(row.durationMinutes),
      timeZone,
    );
    if (windowsOverlap(window, assignedWindow)) {
      busyUserIds.add(row.userId);
    }
  }
  return busyUserIds;
}

/** Rejects when anyone assigned to this booking's tasks already works on another booking in `schedule`. */
export async function assertAssignedStaffFree(
  manager: EntityManager,
  tenantId: string,
  bookingId: string,
  schedule: LockedSchedule,
): Promise<void> {
  const assigned: Array<{ userId: string }> = await manager.query(
    `SELECT t.assigned_user_id AS "userId"
       FROM tasks t
      WHERE t.tenant_id = $1 AND t.booking_id = $2 AND t.deleted_at IS NULL AND t.assigned_user_id IS NOT NULL
     UNION
     SELECT ta.user_id
       FROM task_assignees ta
       INNER JOIN tasks t ON t.id = ta.task_id AND t.tenant_id = ta.tenant_id
      WHERE t.tenant_id = $1 AND t.booking_id = $2 AND t.deleted_at IS NULL`,
    [tenantId, bookingId],
  );
  if (assigned.length === 0) {
    return;
  }

  const busy = await findBusyUserIds(manager, tenantId, {
    userIds: assigned.map((row) => row.userId),
    ...schedule,
    excludeBookingId: bookingId,
  });
  if (busy.size > 0) {
    throw new ConflictException('booking.assigned_staff_conflict');
  }
}
