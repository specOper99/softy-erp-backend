import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { areBackgroundJobsEnabled } from '../queue/background-jobs.runtime';
import { ConsumerInbox } from '../entities/consumer-inbox.entity';
import { OutboxEvent } from '../entities/outbox-event.entity';
import { OUTBOX_EVENTS_QUEUE } from '../events/outbox-envelope';
import { ConsumerInboxService } from '../services/consumer-inbox.service';
import { OutboxDispatcher, OutboxEventProcessor, OutboxRelayService } from '../services/outbox-relay.service';
import { MetricsModule } from '../../modules/metrics/metrics.module';

const backgroundJobsEnabled = areBackgroundJobsEnabled();

/**
 * Outbox hub without feature-module imports (Phase 10).
 * Consumers resolve via ModuleRef (strict:false) from tokens provided by
 * Notifications/Mail/Webhooks/Analytics/Finance modules at app bootstrap.
 */
@Module({
  imports: [
    TypeOrmModule.forFeature([OutboxEvent, ConsumerInbox]),
    MetricsModule,
    ...(backgroundJobsEnabled
      ? [
          BullModule.registerQueue({
            name: OUTBOX_EVENTS_QUEUE,
            defaultJobOptions: {
              attempts: 5,
              backoff: { type: 'exponential', delay: 1_000 },
              removeOnComplete: true,
            },
          }),
        ]
      : []),
  ],
  providers: [
    OutboxDispatcher,
    OutboxRelayService,
    ConsumerInboxService,
    ...(backgroundJobsEnabled ? [OutboxEventProcessor] : []),
  ],
  exports: [OutboxRelayService, ConsumerInboxService, TypeOrmModule],
})
export class OutboxModule {}
