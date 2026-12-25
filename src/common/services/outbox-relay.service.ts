import { InjectQueue, Processor, WorkerHost } from '@nestjs/bullmq';
import { Injectable, Logger, Optional } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { Queue } from 'bullmq';
import { DataSource, In, Repository } from 'typeorm';
import { ConsumerInbox } from '../entities/consumer-inbox.entity';
import { OutboxEvent, OutboxStatus } from '../entities/outbox-event.entity';
import {
  durableCategoriesForEventType,
  isFinancialOutboxEventType,
  isInvoiceOutboxEventType,
  isMailOutboxEventType,
  isNotificationOutboxEventType,
  isWebhookOutboxEventType,
  killSwitchFlagForCategory,
  OUTBOX_EVENTS_QUEUE,
  type DurableOutboxCategory,
  type OutboxEventEnvelope,
} from '../events/outbox-envelope';
import { FlagsService } from '../flags/flags.service';
import {
  OUTBOX_FINANCIAL_CONSUMER,
  OUTBOX_INVOICE_CONSUMER,
  OUTBOX_MAIL_CONSUMER,
  OUTBOX_NOTIFICATION_CONSUMER,
  OUTBOX_WEBHOOK_CONSUMER,
} from '../outbox/outbox-consumer.port';
import { getPgQueryRowCount, toErrorMessage } from '../utils/error.util';
import { MetricsService } from '../../modules/metrics/application/metrics.service';

/** Explicit FAILED reason when all durable category kill switches are off at relay time. */
export const KILL_SWITCH_SKIP_REASON = 'skipped: durable kill switch off';

const MAX_RELAY_ATTEMPTS = 5;
const CLAIM_LEASE_MS = 60_000;
const BATCH_SIZE = 50;
const RETENTION_DAYS = 30;

/**
 * Incentive points accrue on booking completion. This is not a kill-switch category: the event has
 * no legacy CQRS path to fall back to.
 */
export const OUTBOX_INCENTIVE_CONSUMER = Symbol('OUTBOX_INCENTIVE_CONSUMER');

function backoffMs(attempt: number): number {
  return Math.min(60_000, 1_000 * 2 ** Math.max(0, attempt - 1));
}

type OutboxConsumer = { process(envelope: OutboxEventEnvelope): Promise<void> };
type OutboxRoute = { name: string; token: symbol; fallbackInboxName?: string };

/**
 * Routes outbox envelopes to domain consumers.
 * Idempotency: consumers use ConsumerInboxService inside their transaction.
 */
@Injectable()
export class OutboxDispatcher {
  private readonly logger = new Logger(OutboxDispatcher.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly moduleRef: ModuleRef,
    @Optional() private readonly flagsService?: FlagsService,
  ) {}

  private isCategoryEnabled(category: DurableOutboxCategory): boolean {
    const flag = killSwitchFlagForCategory(category);
    return this.flagsService?.isEnabled(flag, {}, true) ?? true;
  }

  private resolveConsumer(token: symbol): OutboxConsumer | undefined {
    try {
      const resolved: unknown = this.moduleRef.get(token, { strict: false });
      return resolved as OutboxConsumer;
    } catch {
      return undefined;
    }
  }

  private routesFor(eventType: string): OutboxRoute[] {
    const routes: OutboxRoute[] = [];
    if (isFinancialOutboxEventType(eventType) && this.isCategoryEnabled('financial')) {
      routes.push({
        name: 'financial',
        token: OUTBOX_FINANCIAL_CONSUMER,
        fallbackInboxName: 'outbox-financial-consumer',
      });
    }
    if (isInvoiceOutboxEventType(eventType) && this.isCategoryEnabled('invoice')) {
      routes.push({ name: 'invoice', token: OUTBOX_INVOICE_CONSUMER, fallbackInboxName: 'outbox-invoice-consumer' });
    }
    if (eventType === 'BookingCompletedEvent') {
      routes.push({ name: 'incentive', token: OUTBOX_INCENTIVE_CONSUMER });
    }
    if (isNotificationOutboxEventType(eventType) && this.isCategoryEnabled('notification')) {
      routes.push({ name: 'notification', token: OUTBOX_NOTIFICATION_CONSUMER });
    }
    if (isMailOutboxEventType(eventType) && this.isCategoryEnabled('mail')) {
      routes.push({ name: 'mail', token: OUTBOX_MAIL_CONSUMER, fallbackInboxName: 'outbox-mail-router' });
    }
    if (isWebhookOutboxEventType(eventType) && this.isCategoryEnabled('webhook')) {
      routes.push({ name: 'webhook', token: OUTBOX_WEBHOOK_CONSUMER, fallbackInboxName: 'outbox-webhook-router' });
    }
    return routes;
  }

  /**
   * Runs every category even when one fails, then throws one error so the event is retried. On the
   * retry the inbox skips the categories that already succeeded.
   */
  async dispatch(envelope: OutboxEventEnvelope): Promise<void> {
    const failures: Array<{ name: string; error: unknown }> = [];
    let handled = false;

    for (const route of this.routesFor(envelope.eventType)) {
      const consumer = this.resolveConsumer(route.token);
      try {
        if (consumer) {
          await consumer.process(envelope);
        } else if (route.fallbackInboxName) {
          await this.recordInboxOnly(route.fallbackInboxName, envelope);
        } else {
          continue;
        }
        handled = true;
      } catch (error: unknown) {
        handled = true;
        failures.push({ name: route.name, error });
      }
    }

    if (failures.length > 0) {
      const summary = failures.map(({ name, error }) => `${name}: ${toErrorMessage(error)}`).join('; ');
      throw new AggregateError(
        failures.map(({ error }) => error),
        `${envelope.eventType} ${envelope.eventId} failed for ${summary}`,
      );
    }

    if (!handled) {
      this.logger.warn(`No durable consumer registered for ${envelope.eventType}`);
    }
  }

  private async recordInboxOnly(consumerName: string, envelope: OutboxEventEnvelope): Promise<void> {
    await this.dataSource.transaction(async (manager) => {
      const inboxRepo = manager.getRepository(ConsumerInbox);
      const existing = await inboxRepo.findOne({
        where: { consumerName, eventId: envelope.eventId },
      });
      if (existing) {
        this.logger.debug(`Duplicate outbox event ${envelope.eventId} — skipping`);
        return;
      }

      await inboxRepo.save({
        consumerName,
        eventId: envelope.eventId,
      });
    });
  }
}

@Injectable()
export class OutboxRelayService {
  private readonly logger = new Logger(OutboxRelayService.name);
  private readonly instanceId = process.env.HOSTNAME ?? `pid-${process.pid}`;

  constructor(
    @InjectRepository(OutboxEvent)
    private readonly outboxRepository: Repository<OutboxEvent>,
    private readonly dataSource: DataSource,
    @Optional() @InjectQueue(OUTBOX_EVENTS_QUEUE) private readonly outboxQueue?: Queue,
    @Optional() private readonly flagsService?: FlagsService,
    @Optional() private readonly metricsService?: MetricsService,
    @Optional() private readonly dispatcher?: OutboxDispatcher,
  ) {}

  @Cron(CronExpression.EVERY_10_SECONDS)
  async processOutbox(): Promise<void> {
    await this.refreshOutboxMetrics();

    if (!this.outboxQueue && !this.dispatcher) {
      return;
    }

    if (this.outboxQueue) {
      try {
        await this.recordFailedJobs(this.outboxQueue);
      } catch (error: unknown) {
        this.logger.error(`outbox-relay: failed-job sweep failed: ${toErrorMessage(error)}`);
      }
    }

    try {
      await this.processBatch();
    } catch (error: unknown) {
      this.logger.error(`outbox-relay: processBatch failed: ${toErrorMessage(error)}`);
    }
  }

  /**
   * Delete delivered rows. DEAD_LETTER / FAILED rows stay for replay, and so do their inbox rows:
   * they stop a replay from repeating the side effects that already succeeded.
   */
  @Cron(CronExpression.EVERY_DAY_AT_4AM)
  async purgeDelivered(): Promise<void> {
    const cutoff = new Date(Date.now() - RETENTION_DAYS * 24 * 60 * 60 * 1000);
    try {
      const events: unknown = await this.dataSource.query(
        `DELETE FROM "outbox_events" WHERE "status" IN ('DISPATCHED', 'PUBLISHED') AND "createdAt" < $1`,
        [cutoff],
      );
      const inbox: unknown = await this.dataSource.query(
        `DELETE FROM "consumer_inbox" i
         WHERE i."processedAt" < $1
           AND NOT EXISTS (SELECT 1 FROM "outbox_events" e WHERE e."id" = i."eventId")`,
        [cutoff],
      );
      this.logger.log(
        `Outbox retention: removed ${getPgQueryRowCount(events)} event(s) and ${getPgQueryRowCount(inbox)} inbox row(s)`,
      );
    } catch (error: unknown) {
      this.logger.error(`outbox-relay: retention failed: ${toErrorMessage(error)}`);
    }
  }

  /**
   * A job that used up its attempts stays in BullMQ's failed set. Record it on the outbox row so it is
   * visible and replayable, then drop the job: jobId = eventId, so a leftover job would make BullMQ
   * ignore the replay. Reading the failed set (not the worker's `failed` event) survives a crash or a
   * database outage at the moment of the last attempt.
   */
  private async recordFailedJobs(queue: Queue): Promise<void> {
    const failedJobs = await queue.getFailed(0, BATCH_SIZE - 1);

    for (const job of failedJobs) {
      if (!job?.id) continue;

      const reason = job.failedReason || 'consumer failed';
      const result = await this.outboxRepository.update(
        { id: job.id, status: In([OutboxStatus.DISPATCHED, OutboxStatus.PUBLISHED]) },
        { status: OutboxStatus.DEAD_LETTER, error: reason, deadLetteredAt: new Date() },
      );
      if (result.affected) {
        this.metricsService?.outboxDeadLetterTotal.inc({ eventType: job.name });
        this.logger.error(`Outbox event ${job.id} (${job.name}) dead-lettered by its consumer: ${reason}`);
      }
      await job.remove();
    }
  }

  /**
   * WP-7.2 — publish pending count + p95 age for Prometheus alerts.
   * Safe no-op when MetricsService is not wired (unit tests).
   */
  private async refreshOutboxMetrics(): Promise<void> {
    if (!this.metricsService) {
      return;
    }

    try {
      const rows = (await this.dataSource.query(
        `
        SELECT
          COUNT(*)::text AS cnt,
          COALESCE(
            PERCENTILE_CONT(0.95) WITHIN GROUP (
              ORDER BY EXTRACT(EPOCH FROM (NOW() - "createdAt"))
            ),
            0
          )::text AS age_p95
        FROM outbox_events
        WHERE status = $1
        `,
        [OutboxStatus.PENDING],
      )) as Array<{ cnt: string; age_p95: string | null }>;
      const first = rows[0];
      const pendingCount = Number(first?.cnt ?? 0);
      const ageP95Seconds = Number(first?.age_p95 ?? 0);
      this.metricsService.setOutboxPendingStats(
        Number.isFinite(pendingCount) ? pendingCount : 0,
        Number.isFinite(ageP95Seconds) ? ageP95Seconds : 0,
      );
    } catch (error: unknown) {
      this.logger.warn(`outbox-relay: metrics refresh failed: ${toErrorMessage(error)}`);
    }
  }

  private async processBatch(): Promise<void> {
    const now = new Date();

    const events = await this.dataSource.transaction(async (manager) => {
      const outboxRepository = manager.getRepository(OutboxEvent);
      const claimedEvents = await outboxRepository
        .createQueryBuilder('event')
        .where('event.status = :status', { status: OutboxStatus.PENDING })
        .andWhere('(event.nextAttemptAt IS NULL OR event.nextAttemptAt <= :now)', { now })
        .andWhere('(event.claimLeaseExpiresAt IS NULL OR event.claimLeaseExpiresAt <= :now)', { now })
        .orderBy('event.createdAt', 'ASC')
        .limit(BATCH_SIZE)
        .setLock('pessimistic_write')
        .setOnLocked('skip_locked')
        .getMany();

      const claimLeaseExpiresAt = new Date(Date.now() + CLAIM_LEASE_MS);
      for (const event of claimedEvents) {
        event.claimedBy = this.instanceId;
        event.claimLeaseExpiresAt = claimLeaseExpiresAt;
      }
      await outboxRepository.save(claimedEvents);

      return claimedEvents;
    });

    if (events.length === 0) {
      return;
    }

    this.logger.log(`Claimed ${events.length} pending outbox events`);

    for (const event of events) {
      await this.relayOne(event);
    }
  }

  private isDurableRelayEnabled(eventType: string): boolean {
    const categories = durableCategoriesForEventType(eventType);
    if (categories.length === 0) {
      return true;
    }
    // Event may belong to multiple categories; relay if any category kill switch is on.
    return categories.some((category) => {
      const flag = killSwitchFlagForCategory(category);
      return this.flagsService?.isEnabled(flag, {}, true) ?? true;
    });
  }

  private async markKillSwitchSkipped(event: OutboxEvent, envelope: OutboxEventEnvelope): Promise<void> {
    // All categories OFF: mark FAILED with explicit reason so ops can
    // `outbox:dlq-replay --reason kill-switch` after a mistaken flip.
    // When any category is still ON, isDurableRelayEnabled stays true and we relay.
    event.status = OutboxStatus.FAILED;
    event.error = KILL_SWITCH_SKIP_REASON;
    event.claimedBy = null;
    event.claimLeaseExpiresAt = null;
    await this.outboxRepository.save(event);
    this.logger.debug(`Skipped durable relay for ${envelope.eventType} (kill switch off)`);
  }

  private applyRelayFailure(event: OutboxEvent, message: string): void {
    event.retryCount = (event.retryCount ?? 0) + 1;
    event.error = message;
    event.nextAttemptAt = new Date(Date.now() + backoffMs(event.retryCount));

    if (event.retryCount >= MAX_RELAY_ATTEMPTS) {
      event.status = OutboxStatus.DEAD_LETTER;
      event.deadLetteredAt = new Date();
      this.metricsService?.outboxDeadLetterTotal.inc({ eventType: event.type });
      this.logger.error(`Outbox event ${event.id} dead-lettered after ${MAX_RELAY_ATTEMPTS} attempts: ${message}`);
    } else {
      this.logger.warn(
        `Outbox relay attempt ${event.retryCount}/${MAX_RELAY_ATTEMPTS} failed for ${event.id}: ${message}`,
      );
    }
  }

  private async relayOne(event: OutboxEvent): Promise<void> {
    const envelope = this.toEnvelope(event);

    if (!this.isDurableRelayEnabled(envelope.eventType)) {
      await this.markKillSwitchSkipped(event, envelope);
      return;
    }

    event.claimedBy = this.instanceId;
    event.claimLeaseExpiresAt = new Date(Date.now() + CLAIM_LEASE_MS);

    try {
      if (this.outboxQueue) {
        await this.outboxQueue.add(envelope.eventType, envelope, {
          jobId: envelope.eventId,
          removeOnComplete: true,
          removeOnFail: false,
        });
      } else {
        // ENABLE_BACKGROUND_JOBS=false: no Redis, so run the consumers here. A failure takes the same
        // backoff / dead-letter path as a failed enqueue.
        await this.dispatcher?.dispatch(envelope);
      }

      event.status = OutboxStatus.DISPATCHED;
      event.dispatchedAt = new Date();
      event.error = null;
      this.logger.log(
        `Dispatched ${envelope.eventType} (${envelope.eventId}) ${this.outboxQueue ? 'to BullMQ' : 'in process'}`,
      );
    } catch (error: unknown) {
      this.applyRelayFailure(event, toErrorMessage(error));
    }

    await this.outboxRepository.save(event);
  }

  toEnvelope(event: OutboxEvent): OutboxEventEnvelope {
    const payload = event.payload ?? {};
    const tenantFromPayload =
      typeof payload.tenantId === 'string' && payload.tenantId.trim() !== '' ? payload.tenantId.trim() : null;

    return {
      eventId: event.id,
      eventType: event.type,
      eventVersion: event.eventVersion ?? 1,
      tenantId: event.tenantId ?? tenantFromPayload,
      aggregateType: event.aggregateType ?? 'unknown',
      aggregateId: event.aggregateId,
      occurredAt: (event.occurredAt ?? event.createdAt).toISOString(),
      payload,
      correlationId: event.correlationId ?? null,
    };
  }
}

type BullmqJob = Parameters<WorkerHost['process']>[0];

@Processor(OUTBOX_EVENTS_QUEUE)
export class OutboxEventProcessor extends WorkerHost {
  private readonly logger = new Logger(OutboxEventProcessor.name);

  constructor(private readonly dispatcher: OutboxDispatcher) {
    super();
  }

  async process(job: BullmqJob, _token?: string): Promise<void> {
    const envelope = job.data as OutboxEventEnvelope;
    this.logger.log(`Processing outbox job ${job.id}: ${envelope.eventType}`);
    await this.dispatcher.dispatch(envelope);
  }
}
