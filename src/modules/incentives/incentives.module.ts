import { Module, forwardRef } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { OutboxModule } from '../../common/outbox/outbox.module';
import { OUTBOX_INCENTIVE_CONSUMER } from '../../common/services/outbox-relay.service';
import { AuditModule } from '../audit/audit.module';
import { IncentivesController } from './api/incentives.controller';
import { IncentivesService } from './application/incentives.service';
import { OutboxIncentiveConsumer } from './infrastructure/outbox-incentive.consumer';
import { IncentiveLedgerEntry } from './infrastructure/persistence/incentive-ledger-entry.entity';
import { Incentive } from './infrastructure/persistence/incentive.entity';
import { IncentiveLedgerRepository } from './infrastructure/incentive-ledger.repository';
import { IncentiveRepository } from './infrastructure/incentive.repository';

@Module({
  imports: [TypeOrmModule.forFeature([Incentive, IncentiveLedgerEntry]), forwardRef(() => AuditModule), OutboxModule],
  controllers: [IncentivesController],
  providers: [
    IncentivesService,
    IncentiveRepository,
    IncentiveLedgerRepository,
    OutboxIncentiveConsumer,
    { provide: OUTBOX_INCENTIVE_CONSUMER, useExisting: OutboxIncentiveConsumer },
  ],
  exports: [IncentivesService, TypeOrmModule],
})
export class IncentivesModule {}
