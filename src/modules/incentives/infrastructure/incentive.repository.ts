import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { TenantAwareRepository } from '../../../common/repositories/tenant-aware.repository';
import { Incentive } from '../infrastructure/persistence/incentive.entity';

@Injectable()
export class IncentiveRepository extends TenantAwareRepository<Incentive> {
  constructor(
    @InjectRepository(Incentive)
    repository: Repository<Incentive>,
  ) {
    super(repository);
  }
}
