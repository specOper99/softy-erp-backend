import { Injectable } from '@nestjs/common';
import { CacheUtilsService } from '../../../common/cache/cache-utils.service';
import { TenantContextService } from '../../../common/services/tenant-context.service';
import { MathUtils } from '../../../common/utils/math.utils';
import { BookingStatus } from '../../bookings/domain/enums/booking-status.enum';
import { BookingRepository } from '../../bookings/infrastructure/booking.repository';
import { getReportCacheVersion } from '../../finance/application/report-cache-version';
import {
  addDays,
  addMonths,
  calendarDateInZone,
  reportCalendarDate,
  resolveTimeZone,
  startOfDayInZone,
} from '../../finance/domain/helpers/calendar-date.util';
import {
  LEDGER_BASE_AMOUNT_SQL,
  LEDGER_SUM_SQL,
  ledgerTotalsFromSums,
  type LedgerSumsRaw,
} from '../../finance/domain/helpers/ledger-totals.util';
import { TransactionRepository } from '../../finance/infrastructure/transaction.repository';
import { Attendance, AttendanceStatus } from '../../hr/domain/entities/attendance.entity';
import { Profile } from '../../hr/domain/entities/profile.entity';
import { ProfileRepository } from '../../hr/infrastructure/profile.repository';
import { NotificationRepository } from '../../notifications/infrastructure/notification.repository';
import { TaskStatus } from '../../tasks/domain/enums/task-status.enum';
import { TaskRepository } from '../../tasks/infrastructure/task.repository';
import { TenantsService } from '../../tenants/application/tenants.service';
import { User } from '../../users/domain/entities/user.entity';
import {
  BookingTrendDto,
  DashboardKpiDto,
  PackageStatsDto,
  ReportPeriod,
  ReportQueryDto,
  RevenueStatsDto,
  RevenueSummaryDto,
  StaffPerformanceDto,
  StudioKpisDto,
} from '../api/dto/dashboard.dto';
import { UpdateDashboardPreferencesDto } from '../api/dto/update-preferences.dto';
import { UserDashboardConfig } from '../domain/entities/user-preference.entity';
import { UserPreferenceRepository } from '../infrastructure/user-preference.repository';

/** `income` limited to one month: the filter goes inside the same shared rule. */
const MONTHLY_INCOME_SQL = `COALESCE(SUM(CASE
  WHEN t.transaction_date < :monthStart OR t.transaction_date >= :monthEnd THEN 0
  WHEN t.type = 'INCOME' THEN ${LEDGER_BASE_AMOUNT_SQL}
  WHEN t.type = 'REFUND' THEN -${LEDGER_BASE_AMOUNT_SQL}
  ELSE 0 END), 0)`;

/** Whole tenant days: `startDate`..`endDate` inclusive, and the same range as instants, [start, end). */
interface DashboardContext {
  tenantId: string;
  timeZone: string;
  startDate: string;
  endDate: string;
  start: Date;
  end: Date;
}

@Injectable()
export class DashboardService {
  constructor(
    private readonly transactionRepository: TransactionRepository,
    private readonly taskRepository: TaskRepository,
    private readonly bookingRepository: BookingRepository,
    private readonly profileRepository: ProfileRepository,
    private readonly preferenceRepository: UserPreferenceRepository,
    private readonly cacheUtils: CacheUtilsService,
    private readonly notificationRepository: NotificationRepository,
    private readonly tenantsService: TenantsService,
  ) {}

  // Cache TTL: 5 minutes for KPIs
  private readonly KPI_CACHE_TTL = 5 * 60 * 1000;

  private getKpiCacheKey(tenantId: string, version: string, period: string): string {
    return `dashboard:kpi:${tenantId}:v${version}:${period}`;
  }

  /** Periods run from the start of the calendar day, month, quarter or year up to today; a week is the last 7 days. */
  private getPeriodStart(query: ReportQueryDto, endDate: string, timeZone: string): string {
    if (query.period === ReportPeriod.CUSTOM && query.startDate) {
      return reportCalendarDate(query.startDate, timeZone);
    }
    const monthStart = `${endDate.slice(0, 7)}-01`;
    switch (query.period) {
      case ReportPeriod.DAY:
        return endDate;
      case ReportPeriod.WEEK:
        return addDays(endDate, -6);
      case ReportPeriod.QUARTER:
        return addMonths(monthStart, -((Number(endDate.slice(5, 7)) - 1) % 3));
      case ReportPeriod.YEAR:
        return `${endDate.slice(0, 4)}-01-01`;
      case ReportPeriod.CUSTOM:
      case ReportPeriod.MONTH:
      case undefined:
      default:
        return monthStart;
    }
  }

  private async getContext(query: ReportQueryDto): Promise<DashboardContext> {
    const tenantId = TenantContextService.getTenantIdOrThrow();
    const timeZone = resolveTimeZone((await this.tenantsService.findOne(tenantId)).timezone);
    const endDate = query.endDate
      ? reportCalendarDate(query.endDate, timeZone)
      : calendarDateInZone(new Date(), timeZone);
    const startDate = this.getPeriodStart(query, endDate, timeZone);

    return {
      tenantId,
      timeZone,
      startDate,
      endDate,
      start: startOfDayInZone(startDate, timeZone),
      end: startOfDayInZone(addDays(endDate, 1), timeZone),
    };
  }

  /** The first and last day that `query` covers, in the tenant's timezone. */
  async getReportDates(query: ReportQueryDto): Promise<{ startDate: string; endDate: string }> {
    const { startDate, endDate } = await this.getContext(query);
    return { startDate, endDate };
  }

  async getKpiSummary(query?: ReportQueryDto, nocache = false): Promise<DashboardKpiDto> {
    const { tenantId, timeZone, startDate, endDate, start, end } = await this.getContext(query ?? {});
    const version = await getReportCacheVersion(this.cacheUtils, tenantId);
    const cacheKey = this.getKpiCacheKey(tenantId, version, `${startDate}_${endDate}`);

    // Try cache first
    if (!nocache) {
      const cached = await this.cacheUtils.get<DashboardKpiDto>(cacheKey);
      if (cached) return cached;
    }

    // Revenue is money received, from the ledger. The booking figures cover bookings made in the period that were
    // confirmed, the same ones the package statistics count.
    const [ledgerResult, bookingsResult, tasksResult, staff] = await Promise.all([
      this.transactionRepository
        .createQueryBuilder('t')
        .select(LEDGER_SUM_SQL.income, 'income')
        .andWhere('t.transactionDate >= :start AND t.transactionDate < :end', { start, end })
        .getRawOne<Pick<LedgerSumsRaw, 'income'>>(),

      this.bookingRepository
        .createQueryBuilder('b')
        .select('COUNT(b.id)', 'total')
        .addSelect('AVG(b.totalPrice)', 'averagePrice')
        .andWhere('b.createdAt >= :start AND b.createdAt < :end', { start, end })
        .andWhere('b.status IN (:...statuses)', { statuses: [BookingStatus.CONFIRMED, BookingStatus.COMPLETED] })
        .getRawOne<{ total: string; averagePrice: string | null }>(),

      this.taskRepository
        .createQueryBuilder('t')
        .select('COUNT(t.id)', 'total')
        .addSelect('SUM(CASE WHEN t.status = :completed THEN 1 ELSE 0 END)', 'completed')
        .andWhere('t.createdAt >= :start AND t.createdAt < :end', { start, end })
        .setParameter('completed', TaskStatus.COMPLETED)
        .getRawOne<{ total: string; completed: string }>(),

      this.countStaff(calendarDateInZone(new Date(), timeZone)),
    ]);

    const totalTasks = MathUtils.parseFinancialAmount(tasksResult?.total, 0);
    const completedTasks = MathUtils.parseFinancialAmount(tasksResult?.completed, 0);

    const result: DashboardKpiDto = {
      totalRevenue: ledgerTotalsFromSums(ledgerResult).income,
      totalBookings: Number(bookingsResult?.total) || 0,
      taskCompletionRate: totalTasks > 0 ? (completedTasks / totalTasks) * 100 : 0,
      averageBookingValue: MathUtils.round(Number(bookingsResult?.averagePrice) || 0),
      activeStaffCount: staff.active,
    };

    // Cache the result
    await this.cacheUtils.set(cacheKey, result, this.KPI_CACHE_TTL);

    return result;
  }

  /** Active means the account can sign in; on leave means attendance says so for `today`. */
  private async countStaff(today: string): Promise<{ total: number; active: number; onLeave: number }> {
    const counts = await this.profileRepository
      .createQueryBuilder('p')
      .leftJoin(User, 'u', 'u.id = p.userId AND u.tenantId = p.tenantId')
      .leftJoin(Attendance, 'a', 'a.userId = p.userId AND a.tenantId = p.tenantId AND a.date = :today', { today })
      .select('COUNT(p.id)', 'total')
      .addSelect('SUM(CASE WHEN u.isActive THEN 1 ELSE 0 END)', 'active')
      .addSelect('SUM(CASE WHEN u.isActive AND a.status IN (:...leave) THEN 1 ELSE 0 END)', 'onLeave')
      .setParameter('leave', [AttendanceStatus.LEAVE, AttendanceStatus.SICK])
      .getRawOne<{ total: string; active: string; onLeave: string }>();

    return {
      total: Number(counts?.total) || 0,
      active: Number(counts?.active) || 0,
      onLeave: Number(counts?.onLeave) || 0,
    };
  }

  async getBookingTrends(query?: ReportQueryDto): Promise<BookingTrendDto[]> {
    const { timeZone, start, end } = await this.getContext(query ?? {});

    const stats = await this.bookingRepository
      .createQueryBuilder('b')
      .select("to_char(b.createdAt AT TIME ZONE :timeZone, 'YYYY-MM-DD')", 'date')
      .setParameter('timeZone', timeZone)
      .addSelect('COUNT(b.id)', 'totalBookings')
      .addSelect('SUM(CASE WHEN b.status = :confirmed THEN 1 ELSE 0 END)', 'confirmedBookings')
      .addSelect('SUM(CASE WHEN b.status = :completed THEN 1 ELSE 0 END)', 'completedBookings')
      .addSelect('SUM(CASE WHEN b.status = :cancelled THEN 1 ELSE 0 END)', 'cancelledBookings')
      .andWhere('b.createdAt >= :start AND b.createdAt < :end', { start, end })
      .setParameter('confirmed', BookingStatus.CONFIRMED)
      .setParameter('completed', BookingStatus.COMPLETED)
      .setParameter('cancelled', BookingStatus.CANCELLED)
      .groupBy('date')
      .orderBy('date', 'ASC')
      .getRawMany<{
        date: string;
        totalBookings: string;
        confirmedBookings: string;
        completedBookings: string;
        cancelledBookings: string;
      }>();

    return stats.map((s) => ({
      date: s.date,
      totalBookings: Number(s.totalBookings) || 0,
      confirmedBookings: Number(s.confirmedBookings) || 0,
      completedBookings: Number(s.completedBookings) || 0,
      cancelledBookings: Number(s.cancelledBookings) || 0,
    }));
  }

  async getRevenueStats(query?: ReportQueryDto): Promise<RevenueStatsDto> {
    const resolvedQuery = query ?? {};
    const { start, end } = await this.getContext(resolvedQuery);

    const sums = await this.transactionRepository
      .createQueryBuilder('t')
      .select(LEDGER_SUM_SQL.income, 'income')
      .addSelect(LEDGER_SUM_SQL.refunds, 'refunds')
      .addSelect(LEDGER_SUM_SQL.expenses, 'expenses')
      .addSelect(LEDGER_SUM_SQL.payroll, 'payroll')
      .andWhere('t.transactionDate >= :start AND t.transactionDate < :end', { start, end })
      .getRawOne<LedgerSumsRaw>();

    const revenueByMonth = await this.getRevenueSummary(resolvedQuery);
    const totals = ledgerTotalsFromSums(sums);

    return {
      totalRevenue: totals.income,
      totalRefunds: totals.refunds,
      totalExpenses: totals.expenses,
      totalPayroll: totals.payroll,
      netProfit: totals.net,
      revenueByMonth,
    };
  }

  async getRevenueSummary(query?: ReportQueryDto): Promise<RevenueSummaryDto[]> {
    const { timeZone, start, end } = await this.getContext(query ?? {});

    const stats = await this.transactionRepository
      .createQueryBuilder('t')
      .select("to_char(t.transactionDate AT TIME ZONE :timeZone, 'YYYY-MM')", 'month')
      .addSelect(LEDGER_SUM_SQL.income, 'income')
      .addSelect(LEDGER_SUM_SQL.payroll, 'payroll')
      .setParameter('timeZone', timeZone)
      .andWhere('t.transactionDate >= :start AND t.transactionDate < :end', { start, end })
      .groupBy('month')
      .orderBy('month', 'ASC')
      .getRawMany<Pick<LedgerSumsRaw, 'income' | 'payroll'> & { month: string }>();

    // Revenue against payouts only: this summary has never included other expenses.
    return stats.map((row) => {
      const { income, payroll, net } = ledgerTotalsFromSums(row);
      return { month: row.month, revenue: income, payouts: payroll, net };
    });
  }

  async getStaffPerformance(query?: ReportQueryDto): Promise<StaffPerformanceDto[]> {
    const { start, end } = await this.getContext(query ?? {});

    const stats = await this.taskRepository
      .createQueryBuilder('task')
      .innerJoin('task.assignedUser', 'user')
      .select("CONCAT(profile.first_name, ' ', profile.last_name)", 'staffName')
      .addSelect('COUNT(task.id)', 'completedTasks')
      .addSelect('SUM(task.commission_snapshot)', 'totalCommission')
      .leftJoin(Profile, 'profile', 'profile.user_id = user.id')
      .andWhere('task.status = :status', { status: TaskStatus.COMPLETED })
      // Older tasks have no completion time.
      .andWhere('COALESCE(task.completedAt, task.updatedAt) >= :start', { start })
      .andWhere('COALESCE(task.completedAt, task.updatedAt) < :end', { end })
      .groupBy('profile.first_name')
      .addGroupBy('profile.last_name')
      .orderBy('SUM(task.commission_snapshot)', 'DESC')
      .take(50)
      .getRawMany<{
        staffName: string;
        completedTasks: string;
        totalCommission: string;
      }>();

    return stats.map((s) => ({
      staffName: s.staffName || 'Unknown Staff',
      completedTasks: Number(s.completedTasks) || 0,
      totalCommission: Number(s.totalCommission) || 0,
    }));
  }

  async getPackageStats(query?: ReportQueryDto): Promise<PackageStatsDto[]> {
    const { start, end } = await this.getContext(query ?? {});

    const stats = await this.bookingRepository
      .createQueryBuilder('b')
      .innerJoin('b.servicePackage', 'pkg')
      .select('pkg.name', 'packageName')
      .addSelect('COUNT(b.id)', 'bookingCount')
      .addSelect('SUM(b.totalPrice)', 'totalRevenue')
      .andWhere('b.createdAt >= :start AND b.createdAt < :end', { start, end })
      .andWhere('b.status IN (:...statuses)', { statuses: [BookingStatus.CONFIRMED, BookingStatus.COMPLETED] })
      .groupBy('pkg.name')
      .orderBy('COUNT(b.id)', 'DESC')
      .take(50)
      .getRawMany<{
        packageName: string;
        bookingCount: string;
        totalRevenue: string;
      }>();

    return stats.map((s) => ({
      packageName: s.packageName,
      bookingCount: Number(s.bookingCount) || 0,
      totalRevenue: Number(s.totalRevenue) || 0,
    }));
  }
  async getUserPreferences(userId: string): Promise<UserDashboardConfig> {
    const prefs = await this.preferenceRepository.findOne({
      where: { userId },
    });
    const config = prefs?.dashboardConfig;
    if (!config || !Array.isArray(config.widgets)) {
      return { widgets: [] };
    }
    return config;
  }

  async updateUserPreferences(userId: string, dto: UpdateDashboardPreferencesDto): Promise<UserDashboardConfig> {
    let prefs = await this.preferenceRepository.findOne({
      where: { userId },
    });

    if (prefs) {
      prefs.dashboardConfig = { widgets: dto.widgets };
    } else {
      prefs = this.preferenceRepository.create({
        userId,
        dashboardConfig: { widgets: dto.widgets },
      });
    }

    const saved = await this.preferenceRepository.save(prefs);
    return saved.dashboardConfig;
  }

  async getStudioKpis(): Promise<StudioKpisDto> {
    const tenantId = TenantContextService.getTenantIdOrThrow();
    const version = await getReportCacheVersion(this.cacheUtils, tenantId);
    const cacheKey = `studio:kpis:${tenantId}:v${version}`;

    // Try cache first (5 min TTL)
    const cached = await this.cacheUtils.get<StudioKpisDto>(cacheKey);
    if (cached) return cached;

    const { timeZone, endDate: todayDate, end: endOfToday } = await this.getContext({});
    const today = startOfDayInZone(todayDate, timeZone);
    const monthStartDate = `${todayDate.slice(0, 7)}-01`;

    // Parallel execution of all queries
    const [bookingsData, tasksData, staffData, revenueData, notificationsData] = await Promise.all([
      // Bookings data
      this.bookingRepository
        .createQueryBuilder('b')
        .select('COUNT(b.id)', 'total')
        .addSelect('SUM(CASE WHEN b.status = :draft THEN 1 ELSE 0 END)', 'pending')
        .addSelect('SUM(CASE WHEN b.status = :confirmed THEN 1 ELSE 0 END)', 'confirmed')
        .addSelect(
          'SUM(CASE WHEN b.event_date >= :today AND b.event_date < :endOfDay AND b.status != :cancelled THEN 1 ELSE 0 END)',
          'todayBookings',
        )
        .setParameter('cancelled', BookingStatus.CANCELLED)
        .setParameter('draft', BookingStatus.DRAFT)
        .setParameter('confirmed', BookingStatus.CONFIRMED)
        .setParameter('today', today)
        .setParameter('endOfDay', endOfToday)
        .getRawOne<{ total: string; pending: string; confirmed: string; todayBookings: string }>(),

      // Tasks data
      this.taskRepository
        .createQueryBuilder('t')
        .select('COUNT(t.id)', 'total')
        .addSelect('SUM(CASE WHEN t.status = :pending THEN 1 ELSE 0 END)', 'pending')
        .addSelect('SUM(CASE WHEN t.status = :inProgress THEN 1 ELSE 0 END)', 'inProgress')
        .addSelect(
          'SUM(CASE WHEN t.dueDate >= :today AND t.dueDate < :endOfDay AND t.status IN (:pending, :inProgress) THEN 1 ELSE 0 END)',
          'todayTasks',
        )
        .setParameter('pending', TaskStatus.PENDING)
        .setParameter('inProgress', TaskStatus.IN_PROGRESS)
        .setParameter('today', today)
        .setParameter('endOfDay', endOfToday)
        .getRawOne<{ total: string; pending: string; inProgress: string; todayTasks: string }>(),

      // Staff data
      this.countStaff(todayDate),

      // Revenue data
      this.transactionRepository
        .createQueryBuilder('t')
        .select(LEDGER_SUM_SQL.income, 'total')
        .addSelect(MONTHLY_INCOME_SQL, 'monthly')
        .setParameter('monthStart', startOfDayInZone(monthStartDate, timeZone))
        .setParameter('monthEnd', startOfDayInZone(addMonths(monthStartDate, 1), timeZone))
        .getRawOne<{ total: string; monthly: string }>(),

      // Notifications data (unread count)
      this.notificationRepository.count({ where: { read: false } }),
    ]);

    const result: StudioKpisDto = {
      // Bookings
      totalBookings: Number(bookingsData?.total) || 0,
      pendingBookings: Number(bookingsData?.pending) || 0,
      confirmedBookings: Number(bookingsData?.confirmed) || 0,
      todayBookings: Number(bookingsData?.todayBookings) || 0,

      // Tasks
      totalTasks: Number(tasksData?.total) || 0,
      pendingTasks: Number(tasksData?.pending) || 0,
      inProgressTasks: Number(tasksData?.inProgress) || 0,
      todayTasks: Number(tasksData?.todayTasks) || 0,

      // Staff
      totalStaff: staffData.total,
      activeStaff: staffData.active,
      onLeaveStaff: staffData.onLeave,

      // Revenue
      totalRevenue: MathUtils.parseFinancialAmount(revenueData?.total, 0),
      monthlyRevenue: MathUtils.parseFinancialAmount(revenueData?.monthly, 0),

      // Notifications
      unreadNotifications: notificationsData || 0,

      // Timestamp
      generatedAt: new Date(),
    };

    // Cache for 5 minutes
    await this.cacheUtils.set(cacheKey, result, this.KPI_CACHE_TTL);

    return result;
  }
}
