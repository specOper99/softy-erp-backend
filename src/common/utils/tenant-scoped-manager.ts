import { Injectable, Logger } from '@nestjs/common';
import type { EventBus, IEvent } from '@nestjs/cqrs';
import { DataSource, EntityManager, QueryRunner } from 'typeorm';
import { TenantContextService } from '../services/tenant-context.service';
import { DomainEventsCollector } from './domain-events.collector';
import { toErrorMessage } from './error.util';

/**
 * TenantScopedManager
 *
 * A utility wrapper for DataSource.transaction() that:
 * 1. Automatically validates tenant context
 * 2. Provides cleaner transaction syntax
 * 3. Ensures proper QueryRunner lifecycle management
 * 4. Reduces boilerplate in service methods
 * 5. Optionally publishes DomainEventsCollector events after commit
 *
 * ## Usage Example:
 *
 * ### Before (Verbose QueryRunner Pattern):
 * ```typescript
 * const queryRunner = this.dataSource.createQueryRunner();
 * await queryRunner.connect();
 * await queryRunner.startTransaction();
 * try {
 *   const result = await queryRunner.manager.save(...);
 *   await queryRunner.commitTransaction();
 *   return result;
 * } catch (error) {
 *   if (queryRunner.isTransactionActive) {
 *     await queryRunner.rollbackTransaction();
 *   }
 *   throw error;
 * } finally {
 *   await queryRunner.release();
 * }
 * ```
 *
 * ### After (TenantScopedManager):
 * ```typescript
 * return this.tenantTx.run(async (manager) => {
 *   const result = await manager.save(...);
 *   return result;
 * });
 * ```
 */
@Injectable()
export class TenantScopedManager {
  private readonly logger = new Logger(TenantScopedManager.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly eventBus?: EventBus,
  ) {}

  /**
   * Execute a function within a tenant-scoped transaction.
   * Automatically validates tenant context and manages QueryRunner lifecycle.
   * When an EventBus is provided, drains DomainEventsCollector and publishes
   * after a successful commit (never on rollback).
   *
   * @param work - Async function that receives EntityManager
   * @returns Promise with the result of the work function
   * @throws Error if tenant context is missing or work function fails
   */
  async run<T>(work: (manager: EntityManager) => Promise<T>): Promise<T> {
    // Validate tenant context early
    const tenantId = TenantContextService.getTenantIdOrThrow();

    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    try {
      const result = await work(queryRunner.manager);
      await queryRunner.commitTransaction();
      this.publishCollectedEvents(queryRunner.manager);
      return result;
    } catch (error) {
      // Discard collected events — never publish after rollback.
      DomainEventsCollector.drain(queryRunner.manager);
      if (queryRunner.isTransactionActive) {
        await queryRunner.rollbackTransaction();
        this.logger.warn(`Transaction rolled back for tenant ${tenantId}: ${toErrorMessage(error)}`);
      }
      throw error;
    } finally {
      await queryRunner.release();
    }
  }

  /**
   * Get the current tenant ID (convenience method).
   * Useful when you need the tenantId within your transaction logic.
   */
  getTenantId(): string {
    return TenantContextService.getTenantIdOrThrow();
  }

  /**
   * Execute with manual QueryRunner access (for advanced cases).
   * Use this when you need direct access to QueryRunner (e.g., for raw SQL).
   *
   * @param work - Async function that receives QueryRunner
   * @returns Promise with the result of the work function
   */
  async runWithQueryRunner<T>(work: (queryRunner: QueryRunner) => Promise<T>): Promise<T> {
    const tenantId = TenantContextService.getTenantIdOrThrow();

    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    try {
      const result = await work(queryRunner);
      await queryRunner.commitTransaction();
      this.publishCollectedEvents(queryRunner.manager);
      return result;
    } catch (error) {
      DomainEventsCollector.drain(queryRunner.manager);
      if (queryRunner.isTransactionActive) {
        await queryRunner.rollbackTransaction();
        this.logger.warn(`Transaction rolled back for tenant ${tenantId}: ${toErrorMessage(error)}`);
      }
      throw error;
    } finally {
      await queryRunner.release();
    }
  }

  private publishCollectedEvents(manager: EntityManager): void {
    const events = DomainEventsCollector.drain(manager);
    if (!events.length) {
      return;
    }
    if (!this.eventBus) {
      this.logger.warn(
        `Discarding ${events.length} domain event(s) after commit — TenantScopedManager has no EventBus`,
      );
      return;
    }
    for (const event of events as IEvent[]) {
      this.eventBus.publish(event);
    }
  }
}
