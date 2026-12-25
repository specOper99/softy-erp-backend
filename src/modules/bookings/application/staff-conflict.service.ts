import { Injectable, NotFoundException } from '@nestjs/common';
import { addDays, parseISO } from 'date-fns';
import { DataSource, EntityManager, In, IsNull, LessThanOrEqual, MoreThanOrEqual } from 'typeorm';
import { TenantContextService } from '../../../common/services/tenant-context.service';
import { ServicePackage } from '../../catalog/domain/entities/service-package.entity';
import { calendarDateInZone } from '../../finance/domain/helpers/calendar-date.util';
import { ProcessingTypeEligibility } from '../../hr/domain/entities/processing-type-eligibility.entity';
import { StaffAvailabilitySlot } from '../../hr/domain/entities/staff-availability-slot.entity';
import { User } from '../../users/domain/entities/user.entity';
import { Booking } from '../domain/entities/booking.entity';
import { ProcessingType } from '../domain/entities/processing-type.entity';
import { BookingStatus } from '../domain/enums/booking-status.enum';
import { findBusyUserIds, getTenantTimeZone } from '../domain/utils/booking-schedule.helper';
import { type BookingWindow, computeBookingWindow, windowsOverlap } from '../domain/utils/booking-window.util';

/** Parse "HH:mm" into total minutes since midnight */
function toMinutes(time: string): number {
  const [h = 0, m = 0] = time.split(':').map(Number);
  return h * 60 + m;
}

interface CheckPackageStaffAvailabilityInput {
  packageId: string;
  eventDate: Date;
  startTime: string;
  durationMinutes?: number;
  excludeBookingId?: string;
  /** Reads through this transaction, so the result is covered by the locks it holds. */
  manager?: EntityManager;
}

export interface StaffAvailabilityResult {
  ok: boolean;
  requiredStaffCount: number;
  eligibleCount: number;
  busyCount: number;
  availableCount: number;
}

/** Every read below goes through this manager and names this tenant. */
interface TenantScope {
  manager: EntityManager;
  tenantId: string;
}

interface OverlapCandidateRecord {
  packageId: string;
  requiredStaffCount: number | string;
  assignedCount: number | string;
  eventDate: Date | string;
  startTime: string;
  durationMinutes: number | string;
}

@Injectable()
export class StaffConflictService {
  constructor(private readonly dataSource: DataSource) {}

  async checkPackageStaffAvailability(input: CheckPackageStaffAvailabilityInput): Promise<StaffAvailabilityResult> {
    const tenantId = TenantContextService.getTenantIdOrThrow();
    const scope: TenantScope = { manager: input.manager ?? this.dataSource.manager, tenantId };
    const servicePackage = await scope.manager.findOne(ServicePackage, {
      where: { id: input.packageId, tenantId },
    });

    if (!servicePackage) {
      throw new NotFoundException('catalog.package_not_found_in_tenant');
    }

    if (servicePackage.skipStaffCheck) {
      return {
        ok: true,
        requiredStaffCount: 0,
        eligibleCount: 0,
        busyCount: 0,
        availableCount: 0,
      };
    }

    const requiredStaffCount = servicePackage.requiredStaffCount;
    const durationMinutes = input.durationMinutes ?? servicePackage.durationMinutes;
    const timeZone = await getTenantTimeZone(scope.manager, tenantId);
    const requestedWindow = computeBookingWindow(input.eventDate, input.startTime, durationMinutes, timeZone);

    const activeProcessingTypeIds = await this.getActiveProcessingTypeIdsForPackage(scope, input.packageId);
    const eligibleUserIds = await this.getEligibleActiveUserIds(scope, activeProcessingTypeIds);
    const eligibleCount = eligibleUserIds.length;

    if (eligibleCount < requiredStaffCount) {
      return {
        ok: false,
        requiredStaffCount,
        eligibleCount,
        busyCount: 0,
        availableCount: eligibleCount,
      };
    }

    // Further filter to staff who have an active availability slot covering the requested day/time
    const scheduledUserIds = await this.getScheduledUserIds(
      scope,
      eligibleUserIds,
      calendarDateInZone(input.eventDate, timeZone),
      input.startTime,
      durationMinutes,
    );
    const scheduledCount = scheduledUserIds.length;

    if (scheduledCount < requiredStaffCount) {
      return {
        ok: false,
        requiredStaffCount,
        eligibleCount: scheduledCount,
        busyCount: 0,
        availableCount: scheduledCount,
      };
    }

    const busyUserIds = await findBusyUserIds(scope.manager, tenantId, {
      userIds: scheduledUserIds,
      window: requestedWindow,
      timeZone,
      excludeBookingId: input.excludeBookingId,
    });
    const reservedCount = await this.countReservedStaff(
      scope,
      scheduledUserIds,
      requestedWindow,
      timeZone,
      input.excludeBookingId,
    );
    const busyCount = Math.min(scheduledCount, busyUserIds.size + reservedCount);
    const availableCount = Math.max(0, scheduledCount - busyCount);

    return {
      ok: availableCount >= requiredStaffCount,
      requiredStaffCount,
      eligibleCount: scheduledCount,
      busyCount,
      availableCount,
    };
  }

  private async getActiveProcessingTypeIdsForPackage(
    { manager, tenantId }: TenantScope,
    packageId: string,
  ): Promise<string[]> {
    const packageProcessingTypes = await manager.find(ProcessingType, {
      where: {
        tenantId,
        packageId,
        isActive: true,
      },
      select: { id: true },
    });

    if (packageProcessingTypes.length === 0) {
      return [];
    }

    const packagePtIds = packageProcessingTypes.map((pt) => pt.id);

    const eligibilities = await manager.find(ProcessingTypeEligibility, {
      where: {
        tenantId,
        processingTypeId: In(packagePtIds),
      },
      select: { processingTypeId: true },
    });

    return Array.from(new Set(eligibilities.map((e) => e.processingTypeId)));
  }

  private async getEligibleActiveUserIds(
    { manager, tenantId }: TenantScope,
    processingTypeIds: string[],
  ): Promise<string[]> {
    if (processingTypeIds.length === 0) {
      return [];
    }

    const eligibilities = await manager.find(ProcessingTypeEligibility, {
      where: {
        tenantId,
        processingTypeId: In(processingTypeIds),
      },
      select: {
        userId: true,
      },
    });

    const eligibleUserIds = Array.from(new Set(eligibilities.map((e) => e.userId)));

    if (eligibleUserIds.length === 0) {
      return [];
    }

    const activeUsers = await manager.find(User, {
      where: {
        tenantId,
        id: In(eligibleUserIds),
        isActive: true,
        deletedAt: IsNull(),
      },
      select: {
        id: true,
      },
    });

    return activeUsers.map((user) => user.id);
  }

  /**
   * Filter eligible user IDs to those who have an active availability slot on the
   * target day-of-week that fully covers the booking time window.
   *
   * `eventDay` is the calendar day in the tenant's timezone. Uses the raw startTime string (e.g. "10:00") and durationMinutes directly so
   * the comparison stays in local-clock minutes and is unaffected by server timezone.
   * Falls back to all eligibleUserIds when no slots are configured (backward-compatible).
   */
  private async getScheduledUserIds(
    { manager, tenantId }: TenantScope,
    eligibleUserIds: string[],
    eventDay: string,
    startTime: string,
    durationMinutes: number,
  ): Promise<string[]> {
    if (eligibleUserIds.length === 0) return [];

    // Server-local midnight: TypeORM writes a `date` parameter from the Date's local fields.
    const eventDateOnly = parseISO(eventDay);
    const dayOfWeek = eventDateOnly.getDay();

    // Find slots for eligible staff on the matching day that are active for eventDate
    const slots = await manager.find(StaffAvailabilitySlot, {
      where: [
        // Open-ended slots
        {
          tenantId,
          userId: In(eligibleUserIds),
          dayOfWeek,
          effectiveFrom: LessThanOrEqual(eventDateOnly),
          effectiveTo: IsNull(),
        },
        // Bounded slots
        {
          tenantId,
          userId: In(eligibleUserIds),
          dayOfWeek,
          effectiveFrom: LessThanOrEqual(eventDateOnly),
          effectiveTo: MoreThanOrEqual(eventDateOnly),
        },
      ],
    });

    // No slots configured at all → fall back to schedule-unaware (legacy) behaviour
    // so tenants that haven't set up staff schedules are not broken.
    if (slots.length === 0) {
      return eligibleUserIds;
    }

    // Compare directly in local-clock minutes — avoids UTC/local mismatch from Date objects
    const reqStartMin = toMinutes(startTime);
    const reqEndMin = reqStartMin + durationMinutes;

    // A staff member is "scheduled" if any of their slots fully covers the booking window.
    // Per-user semantics:
    //   • Has a slot on this day that covers the window → included ✅
    //   • Has a slot on this day that does NOT cover the window → excluded ❌
    //   • Has NO slot on this day at all → included (no restriction configured, legacy) ✅
    const usersWithDaySlots = new Set(slots.map((slot) => slot.userId));
    const scheduledSet = new Set<string>();

    for (const slot of slots) {
      if (toMinutes(slot.startTime) <= reqStartMin && toMinutes(slot.endTime) >= reqEndMin) {
        scheduledSet.add(slot.userId);
      }
    }

    // Users with no slot on this day-of-week are treated as always available (backward-compatible).
    for (const userId of eligibleUserIds) {
      if (!usersWithDaySlots.has(userId)) {
        scheduledSet.add(userId);
      }
    }

    return Array.from(scheduledSet);
  }

  /**
   * Staff that overlapping CONFIRMED bookings still need but have nobody assigned for. A booking only counts when
   * its package can draw on `staffIds`. It is counted in full even if other staff could cover it, so this can refuse
   * a slot that would just fit; assigning the staff, or the admin override, settles it.
   */
  private async countReservedStaff(
    scope: TenantScope,
    staffIds: string[],
    requestedWindow: BookingWindow,
    timeZone: string,
    excludeBookingId?: string,
  ): Promise<number> {
    const query = scope.manager
      .createQueryBuilder(Booking, 'booking')
      .innerJoin(
        ServicePackage,
        'servicePackage',
        'servicePackage.id = booking.packageId AND servicePackage.tenantId = booking.tenantId',
      )
      .where('booking.tenantId = :tenantId', { tenantId: scope.tenantId })
      .andWhere('booking.deletedAt IS NULL')
      .andWhere('booking.status = :bookingStatus', { bookingStatus: BookingStatus.CONFIRMED })
      .andWhere('booking.startTime IS NOT NULL')
      .andWhere('booking.durationMinutes > 0')
      .andWhere('servicePackage.skipStaffCheck = false')
      // Coarse bounds only (an event's date and its start can be a day apart); the exact test is below.
      .andWhere('booking.eventDate < :latest', { latest: addDays<Date>(requestedWindow.end, 2) })
      .andWhere("booking.eventDate + booking.durationMinutes * INTERVAL '1 minute' > :earliest", {
        earliest: addDays<Date>(requestedWindow.start, -2),
      })
      .select('booking.packageId', 'packageId')
      .addSelect('servicePackage.requiredStaffCount', 'requiredStaffCount')
      .addSelect('booking.eventDate', 'eventDate')
      .addSelect('booking.startTime', 'startTime')
      .addSelect('booking.durationMinutes', 'durationMinutes')
      .addSelect(
        `(SELECT COUNT(DISTINCT assigned.user_id) FROM (
            SELECT ta.user_id FROM task_assignees ta
              INNER JOIN tasks t ON t.id = ta.task_id AND t.tenant_id = ta.tenant_id
              WHERE t.booking_id = booking.id AND t.tenant_id = booking.tenant_id AND t.deleted_at IS NULL
            UNION
            SELECT t.assigned_user_id FROM tasks t
              WHERE t.booking_id = booking.id AND t.tenant_id = booking.tenant_id AND t.deleted_at IS NULL
                AND t.assigned_user_id IS NOT NULL
          ) assigned)`,
        'assignedCount',
      );
    if (excludeBookingId) {
      query.andWhere('booking.id != :excludeBookingId', { excludeBookingId });
    }

    const overlapping: Array<{ window: BookingWindow; packageId: string; unfilled: number }> = [];
    for (const row of await query.getRawMany<OverlapCandidateRecord>()) {
      const window = computeBookingWindow(
        new Date(row.eventDate),
        row.startTime,
        Number(row.durationMinutes),
        timeZone,
      );
      const unfilled = Number(row.requiredStaffCount) - Number(row.assignedCount);
      if (unfilled > 0 && windowsOverlap(requestedWindow, window)) {
        overlapping.push({ window, packageId: row.packageId, unfilled });
      }
    }

    const staff = new Set(staffIds);
    const drawsOnStaff = new Map<string, boolean>();
    for (const packageId of new Set(overlapping.map((booking) => booking.packageId))) {
      const packageStaff = await this.getEligibleActiveUserIds(
        scope,
        await this.getActiveProcessingTypeIdsForPackage(scope, packageId),
      );
      drawsOnStaff.set(
        packageId,
        packageStaff.some((userId) => staff.has(userId)),
      );
    }

    // Bookings that follow each other can share the same person, so take the busiest moment and not the sum.
    const competing = overlapping.filter((booking) => drawsOnStaff.get(booking.packageId));
    return competing.reduce((peak, { window: { start } }) => {
      const moment = start > requestedWindow.start ? start : requestedWindow.start;
      const needed = competing
        .filter(({ window }) => window.start <= moment && moment < window.end)
        .reduce((sum, { unfilled }) => sum + unfilled, 0);
      return Math.max(peak, needed);
    }, 0);
  }
}
