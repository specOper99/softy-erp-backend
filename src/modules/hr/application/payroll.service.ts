import { ConflictException, Inject, Injectable, Logger } from '@nestjs/common';
import { EventBus } from '@nestjs/cqrs';
import { Cron } from '@nestjs/schedule';
import { format } from 'date-fns';
import pLimit from 'p-limit';
import { DataSource, EntityManager, QueryFailedError } from 'typeorm';
import { CursorPaginationDto } from '../../../common/dto/cursor-pagination.dto';
import { RuntimeFailure } from '../../../common/errors/runtime-failure';
import { DistributedLockService } from '../../../common/services/distributed-lock.service';
import { TenantContextService } from '../../../common/services/tenant-context.service';
import { CursorPaginationHelper } from '../../../common/utils/cursor-pagination.helper';
import { toErrorMessage, isPostgresUniqueViolation } from '../../../common/utils/error.util';
import { MathUtils } from '../../../common/utils/math.utils';
import { TenantScopedManager } from '../../../common/utils/tenant-scoped-manager';
import { AuditPublisher } from '../../audit/application/audit.publisher';
import { Payout } from '../../finance/domain/entities/payout.entity';
import { Transaction } from '../../finance/domain/entities/transaction.entity';
import { PayoutStatus } from '../../finance/domain/enums/payout-status.enum';
import { PayoutRepository } from '../../finance/infrastructure/payout.repository';
import { PayoutRelayService } from '../../finance/application/payout-relay.service';
import { WALLET_PORT, type WalletPort } from '../../finance/application/ports/wallet.port';
import { MailService } from '../../mail/application/mail.service';
import { TenantsService } from '../../tenants/application/tenants.service';
import { PayrollRunResponseDto, RunPayrollDto } from '../api/dto';
import { PayrollRun, Profile } from '../domain/entities';
import { PayrollRunRepository } from '../infrastructure/payroll-run.repository';
import { ProfileRepository } from '../infrastructure/profile.repository';
import { resolvePayoutGatewayMode } from './payment-gateway.service';

@Injectable()
export class PayrollService {
  private readonly logger = new Logger(PayrollService.name);
  private readonly PAYROLL_BATCH_SIZE = 100;

  private readonly tenantTx: TenantScopedManager;

  constructor(
    private readonly profileRepository: ProfileRepository,
    private readonly payrollRunRepository: PayrollRunRepository,
    private readonly payoutRepository: PayoutRepository,
    @Inject(WALLET_PORT) private readonly walletService: WalletPort,
    _mailService: MailService,
    private readonly auditService: AuditPublisher,
    dataSource: DataSource,
    private readonly tenantsService: TenantsService,
    private readonly distributedLockService: DistributedLockService,
    private readonly payoutRelayService: PayoutRelayService,
    eventBus: EventBus,
  ) {
    this.tenantTx = new TenantScopedManager(dataSource, eventBus);
  }

  /**
   * WORKFLOW 3: Payroll Run (Cron Job)
   * Runs at end of each month (28th at 23:59 to handle all months)
   * Transactional steps:
   * 1. Get all employees with Profile and EmployeeWallet
   * 2. Calculate total: base_salary + payable_balance
   * 3. Queue a PENDING payout for each (the relay posts the PAYROLL expense when it is paid)
   * 4. Reset payable_balance to 0
   * 5. Rollback all on failure
   */
  @Cron('59 23 28 * *') // Run on 28th of each month at 23:59
  async runScheduledPayroll(): Promise<void> {
    if (resolvePayoutGatewayMode() === 'disabled') {
      this.logger.error('Scheduled payroll skipped: PAYOUT_GATEWAY is disabled, so no salary can be paid.');
      return;
    }

    // Use Redis-based distributed lock instead of unsafe PostgreSQL advisory locks
    const result = await this.distributedLockService.withLock(
      'payroll:scheduled-run',
      async () => {
        this.logger.log('Starting scheduled payroll run for all tenants...');

        // Iterate all tenants since cron jobs don't have HTTP request context
        const tenants = await this.tenantsService.findAllForJobs();
        const failedTenants: string[] = [];

        // Goes on even if the lock is lost: payouts are unique per employee and period, and the next run is a month away.
        // PERFORMANCE FIX: Use bounded concurrency instead of sequential processing
        const limit = pLimit(5); // Max 5 concurrent tenant payroll runs

        await Promise.all(tenants.map((tenant) => limit(() => this.processPayrollForTenant(tenant, failedTenants))));

        if (failedTenants.length > 0) {
          throw new RuntimeFailure(`Scheduled payroll failed for tenant(s): ${failedTenants.join(', ')}`);
        }

        this.logger.log('Scheduled payroll run completed for all tenants');
        return { success: true };
      },
      { ttl: 300000 }, // 5 minute TTL for long-running payroll
    );

    if (!result) {
      this.logger.warn('Skipping payroll run: another instance is already holding the lock.');
    }
  }

  async runPayroll(dto: RunPayrollDto = new RunPayrollDto()): Promise<PayrollRunResponseDto> {
    const tenantId = TenantContextService.getTenantIdOrThrow();

    // Refuse up front: queued payouts could never be paid, and the user would not find out why.
    if (resolvePayoutGatewayMode() === 'disabled') {
      throw new ConflictException('hr.payout_gateway_disabled');
    }

    // Resolve target period from DTO or default to current month/year
    const now = new Date();
    const targetMonth = dto.month ?? now.getMonth() + 1;
    const targetYear = dto.year ?? now.getFullYear();
    const payrollPeriod = `${targetYear}-${String(targetMonth).padStart(2, '0')}`;

    // Get total count for batch processing
    const totalCount = await this.profileRepository.count({
      where: { tenantId },
    });

    if (totalCount === 0) {
      this.logger.log(`No profiles found for tenant ${tenantId}, skipping payroll`);
      return {
        totalEmployees: 0,
        totalPayout: 0,
        transactionIds: [],
        processedAt: new Date(),
      };
    }

    const allTransactionIds: string[] = [];
    let totalPayout = 0;
    let totalEmployeesProcessed = 0;
    const batchCount = Math.ceil(totalCount / this.PAYROLL_BATCH_SIZE);
    const failedBatches: Array<{ batchIndex: number; reason: string }> = [];

    this.logger.log(`Starting payroll for tenant ${tenantId}: ${totalCount} profiles in ${batchCount} batches`);

    // Process each batch in its own transaction
    for (let batchIndex = 0; batchIndex < batchCount; batchIndex++) {
      const skip = batchIndex * this.PAYROLL_BATCH_SIZE;

      try {
        const batchResult = await this.processPayrollBatch(tenantId, skip, this.PAYROLL_BATCH_SIZE, payrollPeriod);

        allTransactionIds.push(...batchResult.transactionIds);
        totalPayout += batchResult.totalPayout;
        totalEmployeesProcessed += batchResult.employeesProcessed;

        this.logger.log(
          `Payroll batch ${batchIndex + 1}/${batchCount} completed: ${batchResult.employeesProcessed} employees, $${batchResult.totalPayout}`,
        );
      } catch (error) {
        const reason = toErrorMessage(error);
        failedBatches.push({ batchIndex: batchIndex + 1, reason });
        this.logger.error(`Payroll batch ${batchIndex + 1}/${batchCount} failed for tenant ${tenantId}`, error);
        // Continue processing remaining batches so no employees are silently skipped
      }
    }

    if (failedBatches.length > 0) {
      const runStatus = totalEmployeesProcessed > 0 ? 'PARTIAL' : 'FAILED';
      const failedSummary = failedBatches.map((b) => `batch ${b.batchIndex}: ${b.reason}`).join('; ');
      const failedRun = this.payrollRunRepository.create({
        totalEmployees: totalEmployeesProcessed,
        totalPayout,
        transactionIds: allTransactionIds,
        processedAt: new Date(),
        status: runStatus,
        tenantId,
        notes: `Payroll ${runStatus.toLowerCase()}. Processed ${totalEmployeesProcessed}/${totalCount} employees. Failed batches: ${failedSummary}`,
      });
      await this.payrollRunRepository.save(failedRun);

      await this.auditService.log({
        action: 'PAYROLL_RUN_FAILED',
        entityName: 'Payroll',
        entityId: `${tenantId}-${format(new Date(), 'yyyy-MM')}`,
        newValues: {
          totalEmployees: totalEmployeesProcessed,
          totalPayout,
          transactionIds: allTransactionIds,
          batchCount,
          failedBatches,
        },
        notes: `Payroll ${runStatus.toLowerCase()} for tenant ${tenantId}. ${failedBatches.length} batch(es) failed.`,
      });

      throw new RuntimeFailure('hr.payroll_failed');
    }

    // Final audit log (outside batch transactions)
    await this.auditService.log({
      action: 'PAYROLL_RUN',
      entityName: 'Payroll',
      entityId: `${tenantId}-${format(new Date(), 'yyyy-MM')}`,
      newValues: {
        totalEmployees: totalEmployeesProcessed,
        totalPayout,
        transactionIds: allTransactionIds,
        batchCount,
      },
      notes: `Monthly payroll run completed for ${totalEmployeesProcessed} employees in tenant ${tenantId} across ${batchCount} batches.`,
    });

    // Save PayrollRun record for history
    const payrollRun = this.payrollRunRepository.create({
      totalEmployees: totalEmployeesProcessed,
      totalPayout,
      transactionIds: allTransactionIds,
      processedAt: new Date(),
      status: 'COMPLETED',
      tenantId,
      notes: `Monthly payroll run with ${batchCount} batches.`,
    });
    await this.payrollRunRepository.save(payrollRun);

    return {
      totalEmployees: totalEmployeesProcessed,
      totalPayout,
      transactionIds: allTransactionIds,
      processedAt: payrollRun.processedAt,
    };
  }

  async getPayrollHistory(query?: { getSkip(): number; getTake(): number }): Promise<PayrollRun[]> {
    const resolved = query ?? { getSkip: () => 0, getTake: () => 20 };
    return this.payrollRunRepository.find({
      where: {},
      order: { processedAt: 'DESC' },
      skip: resolved.getSkip(),
      take: resolved.getTake(),
    });
  }

  /** Run payroll inside a tenant CLS context; collect failures without aborting siblings. */
  private async processPayrollForTenant(tenant: { id: string; slug: string }, failedTenants: string[]): Promise<void> {
    try {
      await TenantContextService.run(tenant.id, async () => {
        const payrollResult = await this.runPayroll();
        this.logger.log(
          `Payroll completed for tenant ${tenant.slug}: ${payrollResult.totalEmployees} employees, $${payrollResult.totalPayout} total`,
        );
      });
    } catch (error) {
      this.logger.error(`Payroll run failed for tenant ${tenant.slug}`, error);
      failedTenants.push(tenant.slug);
    }
  }

  async getPayrollHistoryCursor(
    query: CursorPaginationDto,
  ): Promise<{ data: PayrollRun[]; nextCursor: string | null }> {
    const qb = this.payrollRunRepository.createQueryBuilder('payrollRun');

    return CursorPaginationHelper.paginateWithCustomDateField(
      qb,
      {
        cursor: query.cursor,
        limit: query.limit,
        alias: 'payrollRun',
      },
      'processedAt',
    );
  }

  /**
   * Process a single batch of payroll.
   * One transaction per employee queues a PENDING payout, or puts that month's FAILED payout
   * back in the queue. Nothing is posted to the ledger here, so `transactionIds` stays empty:
   * the payout relay posts the PAYROLL expense once, when the payout is paid.
   */
  async processPayrollBatch(
    tenantId: string,
    skip: number,
    take: number,
    payrollPeriod?: string,
  ): Promise<{
    transactionIds: string[];
    totalPayout: number;
    employeesProcessed: number;
  }> {
    const { baseCurrency } = await this.tenantsService.findOne(tenantId);
    const profiles = await this.profileRepository.find({
      where: { tenantId },
      order: { id: 'ASC' },
      skip,
      take,
    });

    let totalPayout = 0;
    let employeesProcessed = 0;

    // Use a single query runner for the batch or multiple?
    // Original was per-employee transaction.
    // We can stick to per-employee for failure isolation.

    const limit = pLimit(5);

    const settled = await Promise.allSettled(
      profiles.map((profile) =>
        limit(async () => {
          const baseSalary = Number(profile.baseSalary) || 0;

          const period = payrollPeriod ?? format(new Date(), 'yyyy-MM');
          const referenceId = `${tenantId}-${profile.id}-${period}`;
          const idempotencyKey = `payroll:${tenantId}:${profile.id}:${period}`;

          try {
            // Idempotency guard OUTSIDE the transaction so two concurrent runs
            // both see any payout committed by the first and skip correctly.
            const existingPayout = await TenantContextService.run(tenantId, () =>
              this.payoutRepository.findOne({ where: { idempotencyKey } }),
            );
            if (existingPayout && existingPayout.status !== PayoutStatus.FAILED) {
              this.logger.log(`Skipping already existing payout for ${idempotencyKey}`);
              return null;
            }

            const result = await this.tenantTx.run((manager) =>
              this.queuePayout(manager, { tenantId, profile, baseSalary, baseCurrency, idempotencyKey, referenceId }),
            );

            if (result) {
              await this.payoutRelayService.notifyLedgerRows(result.reversals);
              totalPayout = MathUtils.add(totalPayout, result.totalAmount);
              employeesProcessed++;
            }
            return null;
          } catch (error) {
            // Unique index violation on idempotency_key: a concurrent run committed
            // first and won the race. Treat this as a successful skip, not a failure.
            if (error instanceof QueryFailedError && isPostgresUniqueViolation(error)) {
              this.logger.log(`Concurrent idempotency collision for ${idempotencyKey}, skipping`);
              return null;
            }
            this.logger.error(`Payroll processing failed for ${profile.firstName} ${profile.lastName}`, error);
            throw error;
          }
        }),
      ),
    );

    const rejected = settled.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
    if (rejected.length > 0) {
      const allReasons = rejected
        .map((r, i) => {
          const reason: unknown = r.reason;
          return `[${i + 1}] ${toErrorMessage(reason)}`;
        })
        .join('; ');
      throw new RuntimeFailure(`Payroll batch failed for ${rejected.length} employee(s): ${allReasons}`);
    }

    return { transactionIds: [], totalPayout, employeesProcessed };
  }

  /**
   * Create this month's payout, or re-queue the FAILED one with today's amounts.
   * Returns null when there is nothing to pay or another run already queued it.
   */
  private async queuePayout(
    manager: EntityManager,
    input: {
      tenantId: string;
      profile: Profile;
      baseSalary: number;
      baseCurrency: Payout['currency'];
      idempotencyKey: string;
      referenceId: string;
    },
  ): Promise<{ totalAmount: number; reversals: Transaction[] } | null> {
    const { tenantId, profile, baseSalary, baseCurrency, idempotencyKey, referenceId } = input;

    const previous = await manager.findOne(Payout, {
      where: { tenantId, idempotencyKey },
      lock: { mode: 'pessimistic_write' },
    });
    if (previous && previous.status !== PayoutStatus.FAILED) {
      return null;
    }

    // A failed payout already returned its commission to the wallet, so this picks it up again.
    const wallet = await this.walletService.getOrCreateWalletWithManager(manager, profile.userId);
    const commissionPayable = wallet ? Number(wallet.payableBalance) || 0 : 0;
    const totalAmount = MathUtils.add(baseSalary, commissionPayable);

    if (totalAmount <= 0) {
      return null; // Skip this employee
    }

    const payout = previous ?? manager.create(Payout, { tenantId, idempotencyKey });
    const reversals = previous ? await this.payoutRelayService.reverseUnpaidPostings(manager, previous) : [];

    Object.assign(payout, {
      amount: totalAmount,
      commissionAmount: commissionPayable,
      payoutDate: new Date(),
      status: PayoutStatus.PENDING,
      notes: previous
        ? `${previous.notes || ''} | Retried payroll for ${referenceId}`
        : `Pending payroll for ${referenceId}`,
      currency: baseCurrency,
      metadata: {
        userId: profile.userId,
        employeeName: `${profile.firstName || ''} ${profile.lastName || ''}`,
        bankAccount: profile.bankAccount || 'NO_BANK_ACCOUNT',
        department: profile.department || 'Operations',
        referenceId,
      },
    });
    await manager.save(payout);

    if (wallet && commissionPayable > 0) {
      await this.walletService.resetPayableBalance(manager, profile.userId);
    }

    return { totalAmount, reversals };
  }

  /** List payouts waiting for ops to confirm a manual bank transfer. */
  async listAwaitingTransferPayouts(limit = 100): Promise<Payout[]> {
    return this.payoutRepository.findAwaitingTransfer(limit);
  }

  /** Confirm manual bank transfer for a payout in AWAITING_TRANSFER. */
  async confirmManualBankTransfer(payoutId: string, bankReference: string): Promise<Payout> {
    return this.payoutRelayService.confirmManualBankTransfer(payoutId, bankReference);
  }
}
