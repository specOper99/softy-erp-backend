import { BadRequestException, ConflictException, Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import pLimit from 'p-limit';
import { DataSource, EntityManager, IsNull, LessThan, LessThanOrEqual } from 'typeorm';
import { TENANT_REPO_PAYOUT } from '../../../common/constants/tenant-repo.tokens';
import { TenantAwareRepository } from '../../../common/repositories/tenant-aware.repository';
import { DistributedLockService } from '../../../common/services/distributed-lock.service';
import { TenantContextService } from '../../../common/services/tenant-context.service';
import { TenantScopedManager } from '../../../common/utils/tenant-scoped-manager';
import { isRecord, readRecordString } from '../../../common/utils/error.util';
import {
  DisabledPaymentGatewayService,
  isManualBankConfirmableGateway,
  PAYMENT_GATEWAY,
  type PaymentGateway,
} from '../../hr/application/payment-gateway.service';
import { TenantsService } from '../../tenants/application/tenants.service';
import { FINANCE } from '../domain/constants';
import { Payout } from '../domain/entities/payout.entity';
import { Transaction } from '../domain/entities/transaction.entity';
import { PayoutStatus } from '../domain/enums/payout-status.enum';
import { TransactionType } from '../domain/enums/transaction-type.enum';
import { FinanceService } from './finance.service';
import { WalletService } from './wallet.service';

@Injectable()
export class PayoutRelayService {
  private readonly logger = new Logger(PayoutRelayService.name);
  private readonly tenantTx: TenantScopedManager;
  private static readonly CRON_LOCK_KEY = `${FINANCE.LOCK.PAYOUT_PROCESSING}:relay`;
  /** A payout still PROCESSING after this long was interrupted between the claim and its outcome. */
  private static readonly INTERRUPTED_AFTER_MS = 15 * FINANCE.TIME.ONE_MINUTE_MS;
  private disabledGatewayLogged = false;

  constructor(
    @Inject(TENANT_REPO_PAYOUT)
    private readonly payoutRepository: TenantAwareRepository<Payout>,
    @Inject(PAYMENT_GATEWAY)
    private readonly paymentGatewayService: PaymentGateway,
    private readonly walletService: WalletService,
    private readonly financeService: FinanceService,
    dataSource: DataSource,
    private readonly distributedLockService: DistributedLockService,
    private readonly tenantsService: TenantsService,
  ) {
    this.tenantTx = new TenantScopedManager(dataSource);
  }

  @Cron(CronExpression.EVERY_MINUTE)
  async processPendingPayouts(): Promise<void> {
    const result = await this.distributedLockService.withLock(
      PayoutRelayService.CRON_LOCK_KEY,
      async (signal) => {
        await this.processBatch(signal);
        return true;
      },
      {
        ttl: FINANCE.TIME.ONE_MINUTE_MS,
        maxRetries: 0,
      },
    );

    if (result === null) {
      this.logger.debug('Skipping payout relay: another instance is running.');
    }
  }

  /** Stops starting new work once `signal` aborts: another instance may be relaying by then. */
  async processBatch(signal?: AbortSignal): Promise<void> {
    if (this.paymentGatewayService instanceof DisabledPaymentGatewayService) {
      // Nothing can be sent, so nothing has failed: payouts stay PENDING until a gateway is configured.
      if (!this.disabledGatewayLogged) {
        this.logger.warn('Payout gateway is disabled; pending payouts are left untouched.');
        this.disabledGatewayLogged = true;
      }
      return;
    }

    const tenants = await this.tenantsService.findAllForJobs();
    const tenantLimit = pLimit(FINANCE.BATCH.MAX_CONCURRENCY);

    await Promise.allSettled(
      tenants.map((tenant) => tenantLimit(() => this.processTenantPendingPayouts(tenant.id, signal))),
    );
  }

  private async processTenantPendingPayouts(tenantId: string, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return;
    await TenantContextService.run(tenantId, async () => {
      await this.recoverInterruptedPayouts();

      const payouts = await this.payoutRepository.find({
        where: {
          status: PayoutStatus.PENDING,
          payoutDate: LessThanOrEqual(new Date()),
        },
        take: FINANCE.BATCH.DEFAULT_BATCH_SIZE,
        order: { payoutDate: 'ASC' },
      });

      if (payouts.length === 0) {
        return;
      }

      this.logger.log(`Tenant ${tenantId}: found ${payouts.length} pending payouts to process`);

      const payoutLimit = pLimit(FINANCE.BATCH.MAX_CONCURRENCY);
      await Promise.allSettled(payouts.map((payout) => payoutLimit(() => this.processSinglePayout(payout, signal))));
    });
  }

  private async processSinglePayout(pending: Payout, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return;
    await TenantContextService.run(pending.tenantId, async () => {
      try {
        // Claim before calling the gateway, so two relays can never send the same payout.
        const claim = await this.payoutRepository.update(
          { id: pending.id, status: PayoutStatus.PENDING },
          { status: PayoutStatus.PROCESSING },
        );
        if (claim.affected !== 1) {
          this.logger.debug(`Payout ${pending.id} was claimed by another worker`);
          return;
        }

        // Re-read: a payroll re-run may have recomputed the amount since the batch was loaded.
        const payout = await this.payoutRepository.findOne({ where: { id: pending.id } });
        if (!payout) return;

        await this.sendClaimedPayout(payout);
      } catch (error) {
        this.logger.error(`Error processing payout ${pending.id}`, error);
      }
    });
  }

  private async sendClaimedPayout(payout: Payout): Promise<void> {
    const loggerMetadata = { payoutId: payout.id, tenantId: payout.tenantId };
    const metadata = this.getPayoutMetadata(payout);
    if (!metadata) {
      this.logger.error(`Payout ${payout.id} missing or invalid metadata`, loggerMetadata);
      await this.failPayout(payout, 'Missing or invalid metadata');
      return;
    }

    if (metadata.bankAccount === 'NO_BANK_ACCOUNT') {
      this.logger.error(`Payout ${payout.id} has no bank account on file`, loggerMetadata);
      await this.failPayout(payout, 'Missing bank account');
      return;
    }

    const gatewayResult = await this.paymentGatewayService.triggerPayout({
      employeeName: metadata.employeeName,
      bankAccount: metadata.bankAccount,
      amount: Number(payout.amount),
      referenceId: metadata.referenceId,
    });

    if (!gatewayResult.success) {
      await this.failPayout(payout, gatewayResult.error || 'Gateway failed');
    } else if (gatewayResult.awaitingTransfer) {
      await this.markAwaitingTransfer(payout, gatewayResult.transactionReference);
    } else {
      await this.completePayout(payout, PayoutStatus.PROCESSING, gatewayResult.transactionReference);
    }
  }

  /**
   * Settle payouts whose worker died after the claim. The gateway is asked what happened;
   * a payout is only queued again when the gateway has never heard of it.
   */
  private async recoverInterruptedPayouts(): Promise<void> {
    const interrupted = await this.payoutRepository.find({
      where: {
        status: PayoutStatus.PROCESSING,
        updatedAt: LessThan(new Date(Date.now() - PayoutRelayService.INTERRUPTED_AFTER_MS)),
      },
      take: FINANCE.BATCH.DEFAULT_BATCH_SIZE,
    });

    for (const payout of interrupted) {
      try {
        const metadata = this.getPayoutMetadata(payout);
        if (!metadata) {
          await this.failPayout(payout, 'Missing or invalid metadata');
          continue;
        }

        const outcome = await this.paymentGatewayService.checkPayoutStatus(metadata.referenceId);
        this.logger.warn(`Payout ${payout.id} was interrupted; gateway reports ${outcome.status}`);
        switch (outcome.status) {
          case 'COMPLETED':
            await this.completePayout(payout, PayoutStatus.PROCESSING, outcome.transactionReference);
            break;
          case 'AWAITING_TRANSFER':
            await this.markAwaitingTransfer(payout, outcome.transactionReference);
            break;
          case 'FAILED':
            await this.failPayout(payout, 'Gateway reported failure');
            break;
          case 'NOT_FOUND':
            await this.payoutRepository.update(
              { id: payout.id, status: PayoutStatus.PROCESSING },
              { status: PayoutStatus.PENDING },
            );
            break;
          case 'PENDING':
            break;
        }
      } catch (error) {
        this.logger.error(`Failed to recover interrupted payout ${payout.id}`, error);
      }
    }
  }

  /**
   * Ops confirms a ManualBankTransfer intent after the bank transfer is executed.
   * Marks the payout COMPLETED and posts the payroll ledger row.
   */
  async confirmManualBankTransfer(payoutId: string, bankReference: string): Promise<Payout> {
    const trimmedRef = bankReference.trim();
    if (!trimmedRef) {
      throw new BadRequestException('Bank reference is required');
    }

    const payout = await this.payoutRepository.findOne({ where: { id: payoutId } });
    if (!payout) {
      throw new NotFoundException(`Payout ${payoutId} not found`);
    }
    if (payout.status !== PayoutStatus.AWAITING_TRANSFER) {
      throw new BadRequestException(`Payout ${payoutId} is ${payout.status}; only AWAITING_TRANSFER can be confirmed`);
    }

    const metadata = this.getPayoutMetadata(payout);
    if (!metadata) {
      throw new BadRequestException(`Payout ${payoutId} has invalid metadata`);
    }

    if (isManualBankConfirmableGateway(this.paymentGatewayService)) {
      const gatewayResult = await this.paymentGatewayService.confirmTransfer(metadata.referenceId, trimmedRef);
      if (gatewayResult.status !== 'COMPLETED') {
        throw new BadRequestException('Gateway rejected bank reference confirmation');
      }
    }

    await this.completePayout(payout, PayoutStatus.AWAITING_TRANSFER, trimmedRef);
    const updated = await this.payoutRepository.findOne({ where: { id: payoutId } });
    if (!updated) {
      throw new NotFoundException(`Payout ${payoutId} not found after confirm`);
    }
    return updated;
  }

  private getPayoutMetadata(
    payout: Payout,
  ): { userId: string; employeeName: string; bankAccount: string; referenceId: string } | null {
    const metadataUnknown: unknown = payout.metadata;
    if (!isRecord(metadataUnknown)) return null;

    const userId = readRecordString(metadataUnknown, 'userId');
    const bankAccount = readRecordString(metadataUnknown, 'bankAccount');
    const referenceId = readRecordString(metadataUnknown, 'referenceId');
    const employeeName = readRecordString(metadataUnknown, 'employeeName');

    if (!userId || userId.length === 0) return null;
    if (!bankAccount || bankAccount.length === 0) return null;

    const finalReferenceId = referenceId != null && referenceId.length > 0 ? referenceId : `PAYOUT-${payout.id}`;
    const finalEmployeeName = employeeName != null && employeeName.length > 0 ? employeeName : 'Employee';

    return {
      userId,
      employeeName: finalEmployeeName,
      bankAccount,
      referenceId: finalReferenceId,
    };
  }

  /**
   * Move a payout from one status to the next, and only from that status.
   * Throws when another request got there first, which rolls back the caller's transaction.
   */
  private async transition(
    manager: EntityManager,
    payout: Payout,
    from: PayoutStatus,
    to: PayoutStatus,
    changes: Partial<Pick<Payout, 'notes' | 'metadata'>>,
  ): Promise<void> {
    const result = await manager.update(
      Payout,
      { id: payout.id, tenantId: payout.tenantId, status: from },
      { ...changes, status: to },
    );
    if (result.affected !== 1) {
      throw new ConflictException('finance.payout_already_processed');
    }
  }

  private findLivePayrollPostings(manager: EntityManager, payout: Payout): Promise<Transaction[]> {
    return manager.find(Transaction, {
      where: {
        tenantId: payout.tenantId,
        payoutId: payout.id,
        type: TransactionType.PAYROLL,
        voidedAt: IsNull(),
        reversalOfId: IsNull(),
      },
    });
  }

  /**
   * Reverse payroll rows of a payout that was not paid. Only payouts created before the ledger
   * was posted on completion can have one. Call `notifyLedgerRows` after the commit.
   */
  async reverseUnpaidPostings(manager: EntityManager, payout: Payout): Promise<Transaction[]> {
    const reversals: Transaction[] = [];
    for (const posting of await this.findLivePayrollPostings(manager, payout)) {
      reversals.push(await this.financeService.voidTransactionWithManager(manager, posting.id, 'payout was not paid'));
    }
    return reversals;
  }

  async notifyLedgerRows(rows: Transaction[]): Promise<void> {
    for (const row of rows) {
      await this.financeService.notifyTransactionCreated(row, row.reversalOfId ?? undefined);
    }
  }

  private async markAwaitingTransfer(payout: Payout, transactionReference?: string): Promise<void> {
    try {
      await this.tenantTx.run((manager) =>
        this.transition(manager, payout, PayoutStatus.PROCESSING, PayoutStatus.AWAITING_TRANSFER, {
          notes: `${payout.notes || ''} | Awaiting manual bank transfer. Intent: ${transactionReference ?? 'n/a'}`,
          metadata: { ...payout.metadata, manualIntentRef: transactionReference ?? null },
        }),
      );
      this.logger.log(`Payout ${payout.id} marked AWAITING_TRANSFER (manual bank)`);
    } catch (error) {
      this.logger.error(`Failed to mark payout ${payout.id} as AWAITING_TRANSFER`, error);
      throw error;
    }
  }

  /** The only place a payroll expense is posted: once, when the payout is paid. */
  private async completePayout(payout: Payout, from: PayoutStatus, transactionReference?: string): Promise<void> {
    try {
      const posted = await this.tenantTx.run(async (manager) => {
        await this.transition(manager, payout, from, PayoutStatus.COMPLETED, {
          notes: `${payout.notes || ''} | TxnRef: ${transactionReference}`,
        });

        // Payouts created by older releases were already posted when payroll ran.
        const existing = await this.findLivePayrollPostings(manager, payout);
        if (existing.length > 0) return [];

        return [
          await this.financeService.createTransactionWithManager(manager, {
            type: TransactionType.PAYROLL,
            amount: Number(payout.amount),
            category: 'Monthly Payroll',
            department: payout.metadata ? readRecordString(payout.metadata, 'department') : undefined,
            payoutId: payout.id,
            description: `Payroll payout completed. Ref: ${transactionReference}`,
            transactionDate: new Date(),
            idempotencyKey: `payout:${payout.id}`,
          }),
        ];
      });

      await this.notifyLedgerRows(posted);

      this.logger.log(`Payout ${payout.id} completed successfully`);
    } catch (error) {
      this.logger.error(`Failed to complete payout ${payout.id} in DB`, error);
      throw error;
    }
  }

  private async failPayout(payout: Payout, reason: string): Promise<void> {
    try {
      const reversals = await this.tenantTx.run(async (manager) => {
        await this.transition(manager, payout, PayoutStatus.PROCESSING, PayoutStatus.FAILED, {
          notes: `${payout.notes || ''} | Failed: ${reason}`,
        });

        const metadata = this.getPayoutMetadata(payout);
        const commissionAmount = Number(payout.commissionAmount) || 0;
        if (metadata && commissionAmount > 0) {
          await this.walletService.refundPayableBalance(manager, metadata.userId, commissionAmount);
        }

        return this.reverseUnpaidPostings(manager, payout);
      });

      await this.notifyLedgerRows(reversals);

      this.logger.warn(`Payout ${payout.id} marked as FAILED. Refunded if applicable.`);
    } catch (error) {
      this.logger.error(`Failed to mark payout ${payout.id} as FAILED`, error);
    }
  }
}
