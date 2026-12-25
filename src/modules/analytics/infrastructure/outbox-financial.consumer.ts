import { Injectable, Logger, Optional } from '@nestjs/common';
import { format } from 'date-fns';
import { DataSource, EntityManager } from 'typeorm';
import {
  DURABLE_FINANCIAL_EVENTS_FLAG,
  isFinancialOutboxEventType,
  type OutboxEventEnvelope,
} from '../../../common/events/outbox-envelope';
import { FlagsService } from '../../../common/flags/flags.service';
import { ConsumerInboxService } from '../../../common/services/consumer-inbox.service';
import { TenantContextService } from '../../../common/services/tenant-context.service';

export const CONSUMER_NAME = 'outbox-financial-consumer';

function asNumber(value: unknown, fallback = 0): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value);
    return Number.isFinite(n) ? n : fallback;
  }
  return fallback;
}

@Injectable()
export class OutboxFinancialConsumer {
  private readonly logger = new Logger(OutboxFinancialConsumer.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly consumerInbox: ConsumerInboxService,
    @Optional() private readonly flagsService?: FlagsService,
  ) {}

  /**
   * Process a durable financial outbox envelope (payment/refund metrics).
   * Throws on failure so BullMQ retries; inbox row is only recorded after successful metrics write.
   */
  async process(envelope: OutboxEventEnvelope): Promise<void> {
    if (!isFinancialOutboxEventType(envelope.eventType)) {
      return;
    }

    if (!(this.flagsService?.isEnabled(DURABLE_FINANCIAL_EVENTS_FLAG, {}, true) ?? true)) {
      this.logger.debug(`Durable financial kill switch off — skipping ${envelope.eventId}`);
      return;
    }

    const tenantId = envelope.tenantId;
    if (!tenantId) {
      throw new Error(`Financial outbox event ${envelope.eventId} missing tenantId`);
    }

    await TenantContextService.run(tenantId, async () =>
      this.dataSource.transaction(async (manager) => {
        const claimed = await this.consumerInbox.tryClaim(CONSUMER_NAME, envelope.eventId, manager);
        if (!claimed) {
          this.logger.debug(`Duplicate financial outbox event ${envelope.eventId} — skipping`);
          return;
        }

        await this.dispatchMetrics(manager, tenantId, envelope);

        await this.consumerInbox.recordProcessed(CONSUMER_NAME, envelope.eventId, manager);
        this.logger.log(`Outbox financial metrics applied for ${envelope.eventType} (${envelope.eventId})`);
      }),
    );
  }

  private async dispatchMetrics(
    manager: EntityManager,
    tenantId: string,
    envelope: OutboxEventEnvelope,
  ): Promise<void> {
    const amount = asNumber(envelope.payload.amount);
    const dateStr = format(new Date(envelope.occurredAt), 'yyyy-MM-dd');

    switch (envelope.eventType) {
      case 'PaymentRecordedEvent':
        await this.applyRevenueDelta(manager, tenantId, dateStr, amount);
        return;
      case 'RefundRecordedEvent':
        await this.applyRevenueDelta(manager, tenantId, dateStr, -Math.abs(amount));
        return;
      default:
        this.logger.warn(`No financial metrics mapping for ${envelope.eventType}`);
    }
  }

  /**
   * Runs on the inbox transaction, so the metric and the "processed" mark commit or roll back together.
   * A single upsert is needed: a caught duplicate-key error would leave the transaction aborted.
   */
  private async applyRevenueDelta(
    manager: EntityManager,
    tenantId: string,
    date: string,
    totalRevenue: number,
  ): Promise<void> {
    if (totalRevenue === 0) return;

    await manager.query(
      `INSERT INTO daily_metrics (tenant_id, date, total_revenue)
       VALUES ($1, $2, $3)
       ON CONFLICT (tenant_id, date)
       DO UPDATE SET total_revenue = daily_metrics.total_revenue + EXCLUDED.total_revenue, updated_at = now()`,
      [tenantId, date, totalRevenue],
    );
  }
}
