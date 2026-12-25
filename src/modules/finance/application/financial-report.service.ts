import { Injectable } from '@nestjs/common';
import { CacheUtilsService } from '../../../common/cache/cache-utils.service';
import { TenantContextService } from '../../../common/services/tenant-context.service';
import { MathUtils } from '../../../common/utils/math.utils';
import {
  BudgetResponseDto,
  CreateBudgetDto,
  FinancialReportFilterDto,
  PackageProfitabilityDto,
  ProfitabilityQueryDto,
} from '../api/dto';
import { DepartmentBudget } from '../domain/entities/department-budget.entity';
import { TransactionType } from '../domain/enums/transaction-type.enum';
import { PnLEntry } from '../domain/types/report.types';
import { BookingRepository } from '../../bookings/infrastructure/booking.repository';
import { TaskStatus } from '../../tasks/domain/enums/task-status.enum';
import { TenantsService } from '../../tenants/application/tenants.service';
import { resolveReportRange, resolveTimeZone } from '../domain/helpers/calendar-date.util';
import {
  LEDGER_BASE_AMOUNT_SQL,
  LEDGER_SUM_SQL,
  ledgerTotalsFromRows,
  ledgerTotalsFromSums,
  type LedgerSumsRaw,
} from '../domain/helpers/ledger-totals.util';
import {
  ClientStatementQueryDto,
  EmployeeStatementQueryDto,
  StatementLineDto,
  StatementResponseDto,
  VendorStatementQueryDto,
} from '../api/dto/statement.dto';

import { DepartmentBudgetRepository } from '../infrastructure/department-budget.repository';
import { PurchaseInvoiceRepository } from '../infrastructure/purchase-invoice.repository';
import { TransactionRepository } from '../infrastructure/transaction.repository';
import { bumpReportCacheVersion, getReportCacheVersion } from './report-cache-version';

const BASE_AMOUNT_SUM_SQL = `SUM(${LEDGER_BASE_AMOUNT_SQL})`;

/**
 * Adds up a ledger total over each booking's own rows; expects the bookings table under the alias `b`.
 * The period picks the events, not the payments: a deposit is often paid a month earlier, and leaving it out
 * while counting the whole commission would understate the profit.
 */
const perBookingLedgerSum = (sum: string): string => `COALESCE(SUM((
  SELECT ${sum}
  FROM transactions t
  WHERE t.tenant_id = b.tenant_id
    AND t.booking_id = b.id
)), 0)`;
const PACKAGE_REVENUE_SQL = perBookingLedgerSum(LEDGER_SUM_SQL.income);
const PACKAGE_EXPENSES_SQL = perBookingLedgerSum(LEDGER_SUM_SQL.expenses);

@Injectable()
export class FinancialReportService {
  constructor(
    private readonly transactionRepository: TransactionRepository,
    private readonly budgetRepository: DepartmentBudgetRepository,
    private readonly purchaseInvoiceRepository: PurchaseInvoiceRepository,
    private readonly cacheUtils: CacheUtilsService,
    private readonly bookingRepository: BookingRepository,
    private readonly tenantsService: TenantsService,
  ) {}

  // Cache TTL: 5 minutes for financial reports (staleness allowed for performance)
  private readonly REPORT_CACHE_TTL = 5 * 60 * 1000;

  private readonly MAX_BUDGET_REPORT_DEPARTMENTS = 500;

  private getReportCacheKey(tenantId: string, version: string, reportType: string, dateRange: string): string {
    return `finance:report:${tenantId}:v${version}:${reportType}:${dateRange}`;
  }

  async invalidateReportCaches(tenantId: string): Promise<void> {
    await bumpReportCacheVersion(this.cacheUtils, tenantId);
  }

  private async getTenantTimeZone(tenantId: string): Promise<string> {
    return resolveTimeZone((await this.tenantsService.findOne(tenantId)).timezone);
  }

  async upsertBudget(dto: CreateBudgetDto): Promise<DepartmentBudget> {
    let budget = await this.budgetRepository.findOne({
      where: {
        department: dto.department,
        period: dto.period,
      },
    });

    if (budget) {
      budget.budgetAmount = dto.budgetAmount;
      budget.startDate = new Date(dto.startDate);
      budget.endDate = new Date(dto.endDate);
      if (dto.notes) budget.notes = dto.notes;
    } else {
      budget = this.budgetRepository.create({
        department: dto.department,
        period: dto.period,
        budgetAmount: dto.budgetAmount,
        startDate: new Date(dto.startDate),
        endDate: new Date(dto.endDate),
        notes: dto.notes,
      });
    }

    return this.budgetRepository.save(budget);
  }

  async getProfitAndLoss(filter: FinancialReportFilterDto, nocache = false) {
    const tenantId = TenantContextService.getTenantIdOrThrow();

    const dateRange = `${filter.startDate}_${filter.endDate}`;
    const version = await getReportCacheVersion(this.cacheUtils, tenantId);
    const cacheKey = this.getReportCacheKey(tenantId, version, 'pnl', dateRange);

    // Try cache first
    if (!nocache) {
      const cached = await this.cacheUtils.get<PnLEntry[]>(cacheKey);
      if (cached) return cached;
    }

    const timeZone = await this.getTenantTimeZone(tenantId);
    const { start, end } = resolveReportRange(filter, timeZone);

    const result = await this.transactionRepository
      .createQueryBuilder('t')
      .andWhere('t.transactionDate >= :start', { start })
      .andWhere('t.transactionDate < :end', { end })
      .select("to_char(t.transactionDate AT TIME ZONE :timeZone, 'YYYY-MM')", 'period')
      .addSelect(LEDGER_SUM_SQL.income, 'income')
      .addSelect(LEDGER_SUM_SQL.refunds, 'refunds')
      .addSelect(LEDGER_SUM_SQL.expenses, 'expenses')
      .addSelect(LEDGER_SUM_SQL.payroll, 'payroll')
      .setParameter('timeZone', timeZone)
      .groupBy('period')
      .orderBy('period', 'ASC')
      .getRawMany<LedgerSumsRaw & { period: string }>();

    const reportData: PnLEntry[] = result.map((row) => ({ period: row.period, ...ledgerTotalsFromSums(row) }));

    // Cache the result
    await this.cacheUtils.set(cacheKey, reportData, this.REPORT_CACHE_TTL);

    return reportData;
  }

  async getBudgetReport(period: string): Promise<BudgetResponseDto[]> {
    const tenantId = TenantContextService.getTenantIdOrThrow();

    const budgets = await this.budgetRepository.find({
      where: { period },
      order: { department: 'ASC' },
      take: this.MAX_BUDGET_REPORT_DEPARTMENTS,
    });

    if (budgets.length === 0) {
      return [];
    }

    // One query for all departments; each budget is matched against its own whole-day date range.
    const spendingByBudget = await this.budgetRepository
      .createQueryBuilder('budget')
      .innerJoin(
        'transactions',
        't',
        `t.tenant_id = budget.tenant_id
          AND t.department = budget.department
          AND t.type IN (:...types)
          AND t.transaction_date >= CAST(budget.start_date AS timestamp) AT TIME ZONE :timeZone
          AND t.transaction_date < CAST(budget.end_date + 1 AS timestamp) AT TIME ZONE :timeZone`,
        {
          types: [TransactionType.EXPENSE, TransactionType.PAYROLL],
          timeZone: await this.getTenantTimeZone(tenantId),
        },
      )
      .select('budget.id', 'budgetId')
      .addSelect(BASE_AMOUNT_SUM_SQL, 'total')
      .andWhere('budget.period = :period', { period })
      .groupBy('budget.id')
      .getRawMany<{ budgetId: string; total: string | null }>();

    // Create a map for O(1) lookup instead of N lookups
    const spendingMap = new Map<string, number>();
    for (const row of spendingByBudget) {
      spendingMap.set(row.budgetId, MathUtils.parseFinancialAmount(row.total));
    }

    // Build report using the map - O(n) instead of O(n²)
    const report: BudgetResponseDto[] = budgets.map((budget) => {
      const actualSpent = spendingMap.get(budget.id) || 0;
      const variance = MathUtils.subtract(Number(budget.budgetAmount), actualSpent);
      const utilizationPercentage =
        Number(budget.budgetAmount) > 0 ? (actualSpent / Number(budget.budgetAmount)) * 100 : 0;

      return {
        id: budget.id,
        department: budget.department,
        budgetAmount: Number(budget.budgetAmount),
        period: budget.period,
        startDate: budget.startDate,
        endDate: budget.endDate,
        actualSpent,
        variance,
        utilizationPercentage,
      };
    });

    return report;
  }

  async getPackageProfitability(query: ProfitabilityQueryDto): Promise<PackageProfitabilityDto[]> {
    const tenantId = TenantContextService.getTenantIdOrThrow();
    const { start, end } = resolveReportRange(query, await this.getTenantTimeZone(tenantId));

    const rows = await this.bookingRepository
      .createQueryBuilder('b')
      .select('b.package_id', 'packageId')
      .addSelect(PACKAGE_REVENUE_SQL, 'revenue')
      .addSelect(PACKAGE_EXPENSES_SQL, 'expenses')
      .addSelect(
        `COALESCE(SUM((
          SELECT COALESCE(
            SUM(
              CASE
                WHEN EXISTS (
                  SELECT 1
                  FROM task_assignees ta
                  WHERE ta.tenant_id = task.tenant_id
                    AND ta.task_id = task.id
                ) THEN (
                  SELECT COALESCE(SUM(ta2.commission_snapshot), 0)
                  FROM task_assignees ta2
                  WHERE ta2.tenant_id = task.tenant_id
                    AND ta2.task_id = task.id
                )
                ELSE COALESCE(task.commission_snapshot, 0)
              END
            ),
            0
          )
          FROM tasks task
          WHERE task.tenant_id = b.tenant_id
            AND task.booking_id = b.id
            AND task.status = :completedTaskStatus
        )), 0)`,
        'commissions',
      )
      .andWhere('b.event_date >= :start', { start })
      .andWhere('b.event_date < :end', { end })
      .groupBy('b.package_id')
      .orderBy('revenue', 'DESC')
      .setParameter('completedTaskStatus', TaskStatus.COMPLETED)
      .getRawMany<{
        packageId: string;
        revenue: string | number;
        commissions: string | number;
        expenses: string | number;
      }>();

    return rows
      .map((row) => {
        const revenue = MathUtils.parseFinancialAmount(row.revenue);
        const commissions = MathUtils.parseFinancialAmount(row.commissions);
        const expenses = MathUtils.parseFinancialAmount(row.expenses);

        return {
          packageId: row.packageId,
          revenue,
          commissions,
          expenses,
          netProfit: MathUtils.subtract(MathUtils.subtract(revenue, commissions), expenses),
        };
      })
      .sort((a, b) => {
        if (b.revenue !== a.revenue) {
          return b.revenue - a.revenue;
        }
        return a.packageId.localeCompare(b.packageId);
      });
  }

  async getClientStatement(query: ClientStatementQueryDto): Promise<StatementResponseDto> {
    const tenantId = TenantContextService.getTenantIdOrThrow();
    const { start, end, currency } = await this.getStatementContext(tenantId, query);

    const rows = await this.transactionRepository
      .createQueryBuilder('t')
      .innerJoin('bookings', 'b', 'b.id = t.booking_id AND b.tenant_id = t.tenant_id')
      .select('t.id', 'id')
      .addSelect('t.type', 'type')
      .addSelect(LEDGER_BASE_AMOUNT_SQL, 'amount')
      .addSelect('t.category', 'category')
      .addSelect('t.description', 'description')
      .addSelect('t.transaction_date', 'transactionDate')
      .addSelect('t.booking_id', 'referenceId')
      .where('t.tenant_id = :tenantId', { tenantId })
      .andWhere('b.client_id = :clientId', { clientId: query.clientId })
      .andWhere('t.transaction_date >= :start', { start })
      .andWhere('t.transaction_date < :end', { end })
      .andWhere('t.type IN (:...types)', {
        types: [TransactionType.INCOME, TransactionType.EXPENSE, TransactionType.REFUND],
      })
      .orderBy('t.transaction_date', 'ASC')
      .addOrderBy('t.created_at', 'ASC')
      .getRawMany<StatementRawRow>();

    return this.buildStatementResponse(query.clientId, query, currency, rows);
  }

  async getVendorStatement(query: VendorStatementQueryDto): Promise<StatementResponseDto> {
    const tenantId = TenantContextService.getTenantIdOrThrow();
    const { start, end, currency } = await this.getStatementContext(tenantId, query);

    const rows = await this.purchaseInvoiceRepository
      .createQueryBuilder('pi')
      .innerJoin('transactions', 't', 't.id = pi.transaction_id AND t.tenant_id = pi.tenant_id')
      .select('t.id', 'id')
      .addSelect('t.type', 'type')
      .addSelect(LEDGER_BASE_AMOUNT_SQL, 'amount')
      .addSelect('t.category', 'category')
      .addSelect('t.description', 'description')
      .addSelect('t.transaction_date', 'transactionDate')
      .addSelect('pi.invoice_number', 'referenceId')
      .andWhere('pi.vendor_id = :vendorId', { vendorId: query.vendorId })
      .andWhere('pi.invoice_date >= :start', { start })
      .andWhere('pi.invoice_date < :end', { end })
      // The reversal row of a voided invoice is not linked to it, so drop the original instead.
      .andWhere('t.voided_at IS NULL')
      .orderBy('pi.invoice_date', 'ASC')
      .addOrderBy('pi.created_at', 'ASC')
      .getRawMany<StatementRawRow>();

    return this.buildStatementResponse(query.vendorId, query, currency, rows);
  }

  async getEmployeeStatement(query: EmployeeStatementQueryDto): Promise<StatementResponseDto> {
    const tenantId = TenantContextService.getTenantIdOrThrow();
    const { start, end, currency } = await this.getStatementContext(tenantId, query);

    const rows = await this.transactionRepository
      .createQueryBuilder('t')
      .innerJoin('payouts', 'p', 'p.id = t.payout_id AND p.tenant_id = t.tenant_id')
      .select('t.id', 'id')
      .addSelect('t.type', 'type')
      .addSelect(LEDGER_BASE_AMOUNT_SQL, 'amount')
      .addSelect('t.category', 'category')
      .addSelect('t.description', 'description')
      .addSelect('t.transaction_date', 'transactionDate')
      .addSelect('t.payout_id', 'referenceId')
      .where('t.tenant_id = :tenantId', { tenantId })
      .andWhere('t.type = :type', { type: TransactionType.PAYROLL })
      .andWhere('t.transaction_date >= :start', { start })
      .andWhere('t.transaction_date < :end', { end })
      .andWhere("p.metadata->>'userId' = :userId", { userId: query.userId })
      .orderBy('t.transaction_date', 'ASC')
      .addOrderBy('t.created_at', 'ASC')
      .getRawMany<StatementRawRow>();

    return this.buildStatementResponse(query.userId, query, currency, rows);
  }

  /** Statement amounts are in the tenant's base currency, so rows in different currencies can be added up. */
  private async getStatementContext(
    tenantId: string,
    range: { startDate: string; endDate: string },
  ): Promise<{ start: Date; end: Date; currency: string }> {
    const tenant = await this.tenantsService.findOne(tenantId);
    return { ...resolveReportRange(range, resolveTimeZone(tenant.timezone)), currency: tenant.baseCurrency };
  }

  private buildStatementResponse(
    entityId: string,
    { startDate, endDate }: { startDate: string; endDate: string },
    currency: string,
    rows: StatementRawRow[],
  ): StatementResponseDto {
    const lines: StatementLineDto[] = rows.map((row) => ({
      id: row.id,
      type: row.type,
      amount: MathUtils.parseFinancialAmount(row.amount),
      category: row.category,
      description: row.description,
      transactionDate: row.transactionDate instanceof Date ? row.transactionDate : new Date(row.transactionDate),
      referenceId: row.referenceId ?? undefined,
    }));

    const { expenses: expense, ...totals } = ledgerTotalsFromRows(lines);

    return {
      entityId,
      startDate,
      endDate,
      currency,
      totals: { ...totals, expense },
      lines,
    };
  }
}

interface StatementRawRow {
  id: string;
  type: TransactionType;
  amount: string | number;
  category: string | null;
  description: string | null;
  transactionDate: Date | string;
  referenceId: string | null;
}
