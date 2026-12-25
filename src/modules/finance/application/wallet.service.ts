import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { EventBus } from '@nestjs/cqrs';
import { DataSource, EntityManager } from 'typeorm';
import { CursorPaginationDto } from '../../../common/dto/cursor-pagination.dto';
import { CombinedPaginationDto } from '../../../common/dto/combined-pagination.dto';
import { TenantContextService } from '../../../common/services/tenant-context.service';
import { CursorPaginationHelper } from '../../../common/utils/cursor-pagination.helper';
import { DomainEventsCollector } from '../../../common/utils/domain-events.collector';
import { isUniqueViolation } from '../../../common/utils/db-error.util';
import { MathUtils } from '../../../common/utils/math.utils';
import { EmployeeWallet } from '../domain/entities/employee-wallet.entity';
import { WalletBalanceUpdatedEvent } from '../domain/events/wallet-balance-updated.event';

import { WalletRepository } from '../infrastructure/wallet.repository';
import type { WalletPort } from './ports/wallet.port';

export type PendingCommissionUpdate = {
  userId: string;
  action: 'add' | 'subtract';
  amount: number;
};

@Injectable()
export class WalletService implements WalletPort {
  private readonly logger = new Logger(WalletService.name);

  constructor(
    private readonly walletRepository: WalletRepository,
    private readonly eventBus: EventBus,
    private readonly dataSource: DataSource,
  ) {}

  /**
   * Read-or-create wallet. Always runs inside a DB transaction with a
   * pessimistic lock so concurrent creates cannot race past the unique index.
   * Prefer {@link getOrCreateWalletWithManager} when already inside a TX.
   */
  async getOrCreateWallet(userId: string): Promise<EmployeeWallet> {
    return this.dataSource.transaction((manager) => this.getOrCreateWalletWithManager(manager, userId));
  }

  async getOrCreateWalletWithManager(manager: EntityManager, userId: string): Promise<EmployeeWallet> {
    const tenantId = TenantContextService.getTenantIdOrThrow();
    let wallet = await manager.findOne(EmployeeWallet, {
      where: { userId, tenantId },
      lock: { mode: 'pessimistic_write' },
    });
    if (!wallet) {
      wallet = manager.create(EmployeeWallet, {
        userId,
        pendingBalance: 0,
        payableBalance: 0,
        tenantId,
      });
      try {
        wallet = await manager.save(wallet);
      } catch (error) {
        if (isUniqueViolation(error)) {
          wallet = await manager.findOne(EmployeeWallet, {
            where: { userId, tenantId },
            lock: { mode: 'pessimistic_write' },
          });
          if (!wallet) {
            throw error;
          }
        } else {
          throw error;
        }
      }
    }
    return wallet;
  }

  async getWalletByUserId(userId: string): Promise<EmployeeWallet | null> {
    return this.walletRepository.findOne({
      where: { userId },
      relations: ['user'],
    });
  }

  async getWalletById(id: string): Promise<EmployeeWallet | null> {
    // TenantAwareRepository scopes by ALS tenantId — cross-tenant ids return null.
    return this.walletRepository.findOne({
      where: { id },
      relations: ['user'],
    });
  }

  async getAllWallets(query: CombinedPaginationDto = new CombinedPaginationDto()): Promise<EmployeeWallet[]> {
    return this.walletRepository.find({
      relations: ['user'],
      skip: query.getSkip(),
      take: query.getTake(),
    });
  }

  async getAllWalletsCursor(
    query: CursorPaginationDto,
  ): Promise<{ data: EmployeeWallet[]; nextCursor: string | null }> {
    const qb = this.walletRepository.createQueryBuilder('wallet');

    qb.leftJoinAndSelect('wallet.user', 'user');

    return CursorPaginationHelper.paginate(qb, {
      cursor: query.cursor,
      limit: query.limit,
      alias: 'wallet',
    });
  }

  /**
   * Add pending commission to a user's wallet.
   * Collects WalletBalanceUpdatedEvent for publish-after-commit by the outer TX.
   * @requires MUST be called within an active transaction context
   */
  async addPendingCommission(manager: EntityManager, userId: string, amount: number): Promise<EmployeeWallet> {
    if (amount <= 0) {
      throw new BadRequestException('wallet.commission_must_be_positive');
    }
    const wallet = await this.getWalletWithLock(manager, userId, 'addPendingCommission', true);
    const oldBalance = Number(wallet.pendingBalance);
    wallet.pendingBalance = MathUtils.add(oldBalance, Number(amount));
    const savedWallet = await manager.save(wallet);

    DomainEventsCollector.collect(
      manager,
      new WalletBalanceUpdatedEvent(
        userId,
        wallet.tenantId,
        oldBalance,
        Number(savedWallet.pendingBalance),
        'pending',
        'Commission added',
      ),
    );

    return savedWallet;
  }

  /**
   * Subtract pending commission from a user's wallet.
   * Collects WalletBalanceUpdatedEvent for publish-after-commit by the outer TX.
   * @requires MUST be called within an active transaction context
   */
  async subtractPendingCommission(manager: EntityManager, userId: string, amount: number): Promise<EmployeeWallet> {
    if (amount <= 0) {
      throw new BadRequestException('wallet.commission_must_be_positive');
    }
    const wallet = await this.getWalletWithLock(manager, userId, 'subtractPendingCommission');
    const currentBalance = Number(wallet.pendingBalance);
    const newBalance = MathUtils.subtract(currentBalance, Number(amount));

    // SECURITY FIX: Negative balance indicates accounting error or fraud attempt
    // Do NOT silently clamp - this must be investigated
    if (newBalance < 0) {
      this.logger.error(
        `[ACCOUNTING_ANOMALY] Wallet balance would be negative for user ${userId}: ` +
          `pendingBalance=${currentBalance}, subtraction=${amount}, result=${newBalance}. ` +
          `Rejecting operation - requires investigation.`,
      );
      throw new BadRequestException(
        `wallet.insufficient_pending_balance: Cannot subtract ${amount} from balance of ${currentBalance}`,
      );
    }

    wallet.pendingBalance = newBalance;
    const savedWallet = await manager.save(wallet);

    DomainEventsCollector.collect(
      manager,
      new WalletBalanceUpdatedEvent(
        userId,
        wallet.tenantId,
        currentBalance,
        newBalance,
        'pending',
        'Commission subtracted',
      ),
    );

    return savedWallet;
  }

  /**
   * Apply multiple pending commission updates in deterministic lock order
   * (sorted by userId) to prevent deadlocks. Events are collected for
   * publish-after-commit.
   */
  async batchPendingCommissionUpdates(
    manager: EntityManager,
    updates: PendingCommissionUpdate[],
  ): Promise<EmployeeWallet[]> {
    if (updates.length === 0) {
      return [];
    }

    const sorted = [...updates].sort((a, b) => a.userId.localeCompare(b.userId));
    const walletsByUser = await this.lockWalletsForBatch(manager, sorted);

    for (const update of sorted) {
      const wallet = walletsByUser.get(update.userId);
      if (!wallet) {
        throw new NotFoundException({
          code: 'wallet.not_found_for_user',
          args: { userId: update.userId },
        });
      }
      this.applyPendingCommissionUpdate(manager, wallet, update);
    }

    const uniqueWallets = [...walletsByUser.values()];
    const saved = await manager.save(EmployeeWallet, uniqueWallets);
    return Array.isArray(saved) ? saved : [saved];
  }

  private async lockWalletsForBatch(
    manager: EntityManager,
    sorted: PendingCommissionUpdate[],
  ): Promise<Map<string, EmployeeWallet>> {
    const walletsByUser = new Map<string, EmployeeWallet>();
    for (const update of sorted) {
      if (walletsByUser.has(update.userId)) {
        continue;
      }
      const wallet = await this.getWalletWithLock(
        manager,
        update.userId,
        'batchPendingCommissionUpdates',
        update.action === 'add',
      );
      walletsByUser.set(update.userId, wallet);
    }
    return walletsByUser;
  }

  private applyPendingCommissionUpdate(
    manager: EntityManager,
    wallet: EmployeeWallet,
    update: PendingCommissionUpdate,
  ): void {
    if (update.amount <= 0) {
      throw new BadRequestException('wallet.commission_must_be_positive');
    }

    if (update.action === 'add') {
      const oldBalance = Number(wallet.pendingBalance);
      wallet.pendingBalance = MathUtils.add(oldBalance, Number(update.amount));
      DomainEventsCollector.collect(
        manager,
        new WalletBalanceUpdatedEvent(
          update.userId,
          wallet.tenantId,
          oldBalance,
          Number(wallet.pendingBalance),
          'pending',
          'Commission added',
        ),
      );
      return;
    }

    const currentBalance = Number(wallet.pendingBalance);
    const newBalance = MathUtils.subtract(currentBalance, Number(update.amount));
    if (newBalance < 0) {
      this.logger.error(
        `[ACCOUNTING_ANOMALY] Wallet balance would be negative for user ${update.userId}: ` +
          `pendingBalance=${currentBalance}, subtraction=${update.amount}, result=${newBalance}.`,
      );
      throw new BadRequestException(
        `wallet.insufficient_pending_balance: Cannot subtract ${update.amount} from balance of ${currentBalance}`,
      );
    }
    wallet.pendingBalance = newBalance;
    DomainEventsCollector.collect(
      manager,
      new WalletBalanceUpdatedEvent(
        update.userId,
        wallet.tenantId,
        currentBalance,
        newBalance,
        'pending',
        'Commission subtracted',
      ),
    );
  }

  /**
   * Move commission from pending to payable balance.
   * Collects WalletBalanceUpdatedEvent for publish-after-commit by the outer TX.
   * @requires MUST be called within an active transaction context
   */
  async moveToPayable(manager: EntityManager, userId: string, amount: number): Promise<EmployeeWallet> {
    if (amount <= 0) {
      throw new BadRequestException('wallet.transfer_must_be_positive');
    }
    const wallet = await this.getWalletWithLock(manager, userId, 'moveToPayable');

    // Validate sufficient pending balance before transfer
    const currentPending = Number(wallet.pendingBalance);
    const transferAmount = Number(amount);

    if (transferAmount > currentPending) {
      throw new BadRequestException(
        `Insufficient pending balance: ${currentPending.toFixed(2)} < ${transferAmount.toFixed(2)}`,
      );
    }

    const oldPayable = Number(wallet.payableBalance);
    wallet.pendingBalance = MathUtils.subtract(currentPending, transferAmount);
    wallet.payableBalance = MathUtils.add(oldPayable, transferAmount);
    const savedWallet = await manager.save(wallet);

    DomainEventsCollector.collect(
      manager,
      new WalletBalanceUpdatedEvent(
        userId,
        wallet.tenantId,
        oldPayable,
        Number(savedWallet.payableBalance),
        'paid',
        'Commission moved to payable',
      ),
    );

    return savedWallet;
  }

  /**
   * Directly add commission to payable balance without requiring a pending balance.
   * Use for legacy task assignments where commission was not tracked through pending.
   * Collects WalletBalanceUpdatedEvent for publish-after-commit by the outer TX.
   * @requires MUST be called within an active transaction context
   */
  async addToPayableBalance(manager: EntityManager, userId: string, amount: number): Promise<EmployeeWallet> {
    if (amount <= 0) {
      throw new BadRequestException('wallet.transfer_must_be_positive');
    }
    const wallet = await this.getWalletWithLock(manager, userId, 'addToPayableBalance', true);
    const oldPayable = Number(wallet.payableBalance);
    wallet.payableBalance = MathUtils.add(oldPayable, amount);
    const savedWallet = await manager.save(wallet);

    DomainEventsCollector.collect(
      manager,
      new WalletBalanceUpdatedEvent(
        userId,
        wallet.tenantId,
        oldPayable,
        Number(savedWallet.payableBalance),
        'paid',
        'Commission accrued (legacy task)',
      ),
    );

    return savedWallet;
  }

  /**
   * Reset payable balance to zero after payout.
   * Collects WalletBalanceUpdatedEvent for publish-after-commit by the outer TX.
   * @requires MUST be called within an active transaction context
   */
  async resetPayableBalance(manager: EntityManager, userId: string): Promise<EmployeeWallet> {
    const wallet = await this.getWalletWithLock(manager, userId, 'resetPayableBalance');
    const oldBalance = Number(wallet.payableBalance);
    wallet.payableBalance = 0;
    const savedWallet = await manager.save(wallet);

    if (oldBalance > 0) {
      DomainEventsCollector.collect(
        manager,
        new WalletBalanceUpdatedEvent(
          userId,
          wallet.tenantId,
          oldBalance,
          0,
          'paid',
          'Payable balance reset after payout',
        ),
      );
    }

    return savedWallet;
  }

  /**
   * Refund payable balance after a failed payout.
   * @requires MUST be called within an active transaction context
   */
  async refundPayableBalance(manager: EntityManager, userId: string, amount: number): Promise<EmployeeWallet> {
    if (amount <= 0) {
      return this.getOrCreateWalletWithManager(manager, userId);
    }

    const wallet = await this.getWalletWithLock(manager, userId, 'refundPayableBalance');

    wallet.payableBalance = MathUtils.add(Number(wallet.payableBalance), amount);
    this.logger.log(`Refunded $${amount} to user ${userId} payable balance`);
    return manager.save(wallet);
  }

  /**
   * Publish events drained from a manager after the outer transaction commits.
   * Used by workflows that own `DataSource.transaction` directly (not TenantScopedManager).
   */
  publishDrainedEvents(manager: EntityManager): void {
    const events = DomainEventsCollector.drain(manager);
    for (const event of events) {
      this.eventBus.publish(event);
    }
  }

  /**
   * Validates that an EntityManager is within an active transaction.
   * Prevents wallet race conditions by ensuring atomic operations.
   */
  private assertTransactionActive(manager: EntityManager, methodName: string): void {
    if (!manager.queryRunner?.isTransactionActive) {
      throw new Error(`${methodName} must be called within an active transaction context`);
    }
  }

  private async getWalletWithLock(
    manager: EntityManager,
    userId: string,
    methodName: string,
    createIfMissing = false,
  ): Promise<EmployeeWallet> {
    this.assertTransactionActive(manager, methodName);
    const tenantId = TenantContextService.getTenantIdOrThrow();

    const wallet = await manager.findOne(EmployeeWallet, {
      where: { userId, tenantId },
      lock: { mode: 'pessimistic_write' },
    });

    if (!wallet) {
      if (createIfMissing) {
        return this.getOrCreateWalletWithManager(manager, userId);
      } else {
        throw new NotFoundException({
          code: 'wallet.not_found_for_user',
          args: { userId },
        });
      }
    }
    return wallet;
  }
}
