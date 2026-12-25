import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import type { OutboxEventEnvelope } from '../../../common/events/outbox-envelope';
import { ConsumerInboxService } from '../../../common/services/consumer-inbox.service';
import { TenantContextService } from '../../../common/services/tenant-context.service';
import { IncentivesService } from '../application/incentives.service';

const CONSUMER_NAME = 'outbox-incentive-consumer';

/** Awards incentive points when a booking is completed. */
@Injectable()
export class OutboxIncentiveConsumer {
  constructor(
    private readonly dataSource: DataSource,
    private readonly consumerInbox: ConsumerInboxService,
    private readonly incentivesService: IncentivesService,
  ) {}

  async process(envelope: OutboxEventEnvelope): Promise<void> {
    if (envelope.eventType !== 'BookingCompletedEvent') return;

    const tenantId = envelope.tenantId;
    if (!tenantId) {
      throw new Error(`Incentive outbox event ${envelope.eventId} missing tenantId`);
    }

    await TenantContextService.run(tenantId, async () =>
      this.dataSource.transaction(async (manager) => {
        if (!(await this.consumerInbox.tryClaim(CONSUMER_NAME, envelope.eventId, manager))) return;
        await this.incentivesService.accrueForCompletedBooking(envelope.aggregateId, manager);
      }),
    );
  }
}
