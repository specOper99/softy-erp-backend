import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { TenantAwareRepository } from '../../../common/repositories/tenant-aware.repository';
import { IncentiveLedgerEntry } from './persistence/incentive-ledger-entry.entity';

@Injectable()
export class IncentiveLedgerRepository extends TenantAwareRepository<IncentiveLedgerEntry> {
  constructor(
    @InjectRepository(IncentiveLedgerEntry)
    repository: Repository<IncentiveLedgerEntry>,
  ) {
    super(repository);
  }
}
