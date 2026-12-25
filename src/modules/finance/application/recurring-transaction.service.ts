import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import pLimit from 'p-limit';
import { DataSource, EntityManager } from 'typeorm';
import { CursorPaginationDto } from '../../../common/dto/cursor-pagination.dto';
import { CombinedPaginationDto } from '../../../common/dto/combined-pagination.dto';
import { DistributedLockService } from '../../../common/services/distributed-lock.service';
import { TenantContextService } from '../../../common/services/tenant-context.service';
import { CursorPaginationHelper } from '../../../common/utils/cursor-pagination.helper';
import { TenantsService } from '../../tenants/application/tenants.service';
import { FINANCE } from '../domain/constants';
import { CreateRecurringTransactionDto, UpdateRecurringTransactionDto } from '../api/dto/recurring-transaction.dto';
import { RecurringStatus, RecurringTransaction } from '../domain/entities/recurring-transaction.entity';
import { Transaction } from '../domain/entities/transaction.entity';
import {
  addDays,
  calendarDateInZone,
  middayInZone,
  resolveTimeZone,
  toCalendarDate,
} from '../domain/helpers/calendar-date.util';
import { isScheduleFinished, nextOccurrence } from '../domain/helpers/recurring-schedule.util';
import { toRruleString } from '../domain/helpers/rrule-helper';
import { FinanceService } from './finance.service';

import { toErrorMessage } from '../../../common/utils/error.util';
import { RecurringTransactionRepository } from '../infrastructure/recurring-transaction.repository';

@Injectable()
export class RecurringTransactionService {
  private readonly logger = new Logger(RecurringTransactionService.name);
  /** Lock key for recurring transaction cron job */
  private static readonly CRON_LOCK_KEY = `${FINANCE.LOCK.RECURRING_TRANSACTION}:cron`;
  /** Missed periods posted per rule in one run; anything beyond that waits for the next run. */
  private static readonly MAX_OCCURRENCES_PER_RUN = 31;

  constructor(
    private readonly recurringRepo: RecurringTransactionRepository,
    private readonly financeService: FinanceService,
    private readonly dataSource: DataSource,
    private readonly distributedLockService: DistributedLockService,
    private readonly tenantsService: TenantsService,
  ) {}

  async create(dto: CreateRecurringTransactionDto): Promise<RecurringTransaction> {
    const startDate = toCalendarDate(dto.startDate);
    const rt = this.recurringRepo.create({
      ...dto,
      startDate,
      endDate: dto.endDate ? toCalendarDate(dto.endDate) : null,
      nextRunDate: startDate,
      status: RecurringStatus.ACTIVE,
      rruleString: toRruleString(dto.frequency, dto.interval ?? 1, startDate),
    });
    return this.recurringRepo.save(rt);
  }

  async findAll(query: CombinedPaginationDto): Promise<RecurringTransaction[]> {
    return this.recurringRepo.find({
      skip: query.getSkip(),
      take: query.getTake(),
    });
  }

  async findAllCursor(
    query: CursorPaginationDto,
  ): Promise<{ data: RecurringTransaction[]; nextCursor: string | null }> {
    const limit = query.limit || 20;

    const qb = this.recurringRepo.createQueryBuilder('rt');

    return CursorPaginationHelper.paginate(qb, {
      cursor: query.cursor,
      limit,
      alias: 'rt',
    });
  }

  async findOne(id: string): Promise<RecurringTransaction> {
    const rt = await this.recurringRepo.findOne({ where: { id } });
    if (!rt) throw new NotFoundException('finance.recurring_not_found');
    return rt;
  }

  async update(id: string, dto: UpdateRecurringTransactionDto): Promise<RecurringTransaction> {
    const rt = await this.findOne(id);
    if (dto.name !== undefined) rt.name = dto.name;
    if (dto.type !== undefined) rt.type = dto.type;
    if (dto.amount !== undefined) rt.amount = dto.amount;
    if (dto.currency !== undefined) rt.currency = dto.currency;
    if (dto.category !== undefined) rt.category = dto.category;
    if (dto.department !== undefined) rt.department = dto.department;
    if (dto.description !== undefined) rt.description = dto.description;
    if (dto.frequency !== undefined) rt.frequency = dto.frequency;
    if (dto.interval !== undefined) rt.interval = dto.interval;
    if (dto.startDate !== undefined) {
      rt.startDate = toCalendarDate(dto.startDate);
      // A rule that has not run yet is still waiting for its old start date.
      if (rt.runCount === 0) rt.nextRunDate = rt.startDate;
    }
    if (dto.endDate !== undefined) rt.endDate = dto.endDate ? toCalendarDate(dto.endDate) : null;
    if (dto.maxOccurrences !== undefined) rt.maxOccurrences = dto.maxOccurrences;
    if (dto.notifyBeforeDays !== undefined) rt.notifyBeforeDays = dto.notifyBeforeDays;
    if (dto.status !== undefined) {
      if (rt.status === RecurringStatus.FAILED && dto.status === RecurringStatus.ACTIVE) rt.failureCount = 0;
      rt.status = dto.status;
    }

    // Re-derive RRULE whenever a field that affects scheduling changes.
    if (dto.frequency !== undefined || dto.interval !== undefined || dto.startDate !== undefined) {
      rt.rruleString = toRruleString(rt.frequency, rt.interval, rt.startDate);
    }

    return this.recurringRepo.save(rt);
  }

  async remove(id: string): Promise<void> {
    const rt = await this.findOne(id);
    await this.recurringRepo.remove(rt);
  }

  @Cron('0 0 * * *')
  async processDueTransactions() {
    // Use Redis-based distributed lock for multi-replica deployments
    const result = await this.distributedLockService.withLock(
      RecurringTransactionService.CRON_LOCK_KEY,
      async () => {
        this.logger.log('Processing recurring transactions...');

        // Intentionally global query for cron - processes all tenants, each in its own context
        const dueTransactions = await this.dataSource
          .createQueryBuilder(RecurringTransaction, 'rt')
          .where('rt.status = :status', { status: RecurringStatus.ACTIVE })
          // One day ahead of UTC, for tenants where it is already tomorrow; each rule then checks its own date.
          .andWhere('rt.nextRunDate <= :latest', { latest: addDays(calendarDateInZone(new Date(), 'UTC'), 1) })
          .orderBy('rt.nextRunDate', 'ASC')
          .take(FINANCE.BATCH.MAX_BATCH_SIZE)
          .getMany();

        // Safe even if the lock is lost: each period is posted under a row lock and an idempotency key.
        // Use bounded concurrency to prevent resource exhaustion
        const limit = pLimit(FINANCE.BATCH.MAX_CONCURRENCY);
        const results = await Promise.allSettled(dueTransactions.map((rt) => limit(() => this.processTransaction(rt))));

        // Derive counts from per-transaction return values so that handled
        // failures (which save failureCount/lastError then return { ok: false })
        // are accurately counted rather than being swallowed as "fulfilled".
        const failed = results.filter(
          (r) => r.status === 'rejected' || (r.status === 'fulfilled' && !r.value.ok),
        ).length;
        const succeeded = results.filter((r) => r.status === 'fulfilled' && r.value.ok).length;
        this.logger.log(
          `Processed ${dueTransactions.length} recurring transactions: ${succeeded} succeeded, ${failed} failed`,
        );

        return { total: dueTransactions.length, succeeded, failed };
      },
      {
        ttl: FINANCE.TIME.FIVE_MINUTES_MS, // 5 minute lock TTL for batch processing
        maxRetries: 0, // Don't retry - let next cron tick handle it
      },
    );

    if (result === null) {
      this.logger.log('Skipping recurring transactions - another instance holds the lock');
    }
  }

  /** Posts every period of a rule that has come due, oldest first. */
  private async processTransaction(rt: RecurringTransaction): Promise<{ ok: boolean }> {
    return TenantContextService.run(rt.tenantId, async () => {
      try {
        const { timezone } = await this.tenantsService.findOne(rt.tenantId);
        const timeZone = resolveTimeZone(timezone);
        const today = calendarDateInZone(new Date(), timeZone);

        for (let run = 0; run < RecurringTransactionService.MAX_OCCURRENCES_PER_RUN; run++) {
          const { posted, hasMore } = await this.dataSource.transaction((manager) =>
            this.postNextOccurrence(manager, rt, today, timeZone),
          );
          if (posted) await this.notifyPosted(posted);
          if (!hasMore) break;
        }
        return { ok: true };
      } catch (error) {
        await this.recordFailure(rt, error);
        return { ok: false };
      }
    });
  }

  /**
   * Post the rule's next due period and move the rule on, in one transaction. A crash leaves both
   * undone, and the idempotency key stops a period from being posted again if the rule's dates are edited.
   */
  private async postNextOccurrence(
    manager: EntityManager,
    { id, tenantId }: RecurringTransaction,
    today: string,
    timeZone: string,
  ): Promise<{ posted: Transaction | null; hasMore: boolean }> {
    const rule = await manager.findOne(RecurringTransaction, {
      where: { id, tenantId },
      lock: { mode: 'pessimistic_write' },
    });
    if (rule?.status !== RecurringStatus.ACTIVE || rule.nextRunDate > today) {
      return { posted: null, hasMore: false };
    }

    const dueDate = rule.nextRunDate;
    if (isScheduleFinished(rule, dueDate)) {
      await manager.update(RecurringTransaction, { id, tenantId }, { status: RecurringStatus.COMPLETED });
      return { posted: null, hasMore: false };
    }

    const idempotencyKey = `recurring:${id}:${dueDate}`;
    const alreadyPosted = await manager.exists(Transaction, { where: { tenantId, idempotencyKey } });
    const runCount = alreadyPosted ? rule.runCount : rule.runCount + 1;
    const posted = alreadyPosted
      ? null
      : await this.financeService.createTransactionWithManager(manager, {
          type: rule.type,
          amount: Number(rule.amount),
          currency: rule.currency,
          category: rule.category,
          department: rule.department,
          description: `${rule.description || rule.name} (Recurring #${runCount})`,
          transactionDate: middayInZone(dueDate, timeZone),
          idempotencyKey,
        });

    const nextRunDate = nextOccurrence(rule, dueDate);
    const finished = isScheduleFinished({ ...rule, runCount }, nextRunDate);
    await manager.update(
      RecurringTransaction,
      { id, tenantId },
      {
        lastRunDate: dueDate,
        runCount,
        nextRunDate,
        status: finished ? RecurringStatus.COMPLETED : RecurringStatus.ACTIVE,
        failureCount: 0,
        lastError: () => 'NULL',
      },
    );

    return { posted, hasMore: !finished && nextRunDate <= today };
  }

  /** The period is already committed, so a failing cache or listener must not count as a failed run. */
  private async notifyPosted(posted: Transaction): Promise<void> {
    try {
      await this.financeService.notifyTransactionCreated(posted);
    } catch (error) {
      this.logger.error(`Recurring transaction ${posted.id} was posted but listeners were not notified`, error);
    }
  }

  /** Mark the rule FAILED after 3 failed runs in a row, so it cannot retry forever. */
  private async recordFailure(rt: RecurringTransaction, error: unknown): Promise<void> {
    const failureCount = (rt.failureCount || 0) + 1;
    const lastError = toErrorMessage(error);
    const status = failureCount >= 3 ? RecurringStatus.FAILED : RecurringStatus.ACTIVE;

    await this.recurringRepo.update({ id: rt.id, status: RecurringStatus.ACTIVE }, { failureCount, lastError, status });

    this.logger.error(`Failed to process recurring transaction ${rt.id} (attempt ${failureCount})`, error);
    if (status === RecurringStatus.FAILED) {
      this.logger.error(`Recurring transaction ${rt.id} permanently failed after 3 attempts: ${lastError}`);
    }
  }
}
