import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { LessThanOrEqual, Repository } from 'typeorm';
import { TenantAwareRepository } from '../../../common/repositories/tenant-aware.repository';
import { Payout } from '../domain/entities/payout.entity';
import { PayoutStatus } from '../domain/enums/payout-status.enum';

/** Not settled yet. PROCESSING lasts seconds; an old one means its worker was interrupted. */
const OPEN_PAYOUT_STATUSES = [PayoutStatus.PENDING, PayoutStatus.PROCESSING, PayoutStatus.AWAITING_TRANSFER];

@Injectable()
export class PayoutRepository extends TenantAwareRepository<Payout> {
  constructor(
    @InjectRepository(Payout)
    repository: Repository<Payout>,
  ) {
    super(repository);
  }

  /**
   * Find pending payouts ready for relay processing within the current tenant.
   */
  async findPendingForRelay(limit: number): Promise<Payout[]> {
    return this.find({
      where: {
        status: PayoutStatus.PENDING,
        payoutDate: LessThanOrEqual(new Date()),
      },
      take: limit,
      order: { payoutDate: 'ASC' },
    });
  }

  /**
   * Find payouts stuck in PENDING, PROCESSING or AWAITING_TRANSFER longer than the specified duration.
   * AWAITING_TRANSFER is expected until ops confirms; still surfaces for monitoring.
   */
  async findStuckPayouts(olderThanMinutes: number, limit = 100): Promise<Payout[]> {
    const cutoffDate = new Date(Date.now() - olderThanMinutes * 60 * 1000);

    // Use andWhere (not where) so TenantAwareRepository's tenant scope stays intact.
    return this.createQueryBuilder('payout')
      .andWhere('payout.status IN (:...statuses)', {
        statuses: OPEN_PAYOUT_STATUSES,
      })
      .andWhere('payout.payoutDate < :cutoffDate', { cutoffDate })
      .orderBy('payout.payoutDate', 'ASC')
      .take(limit)
      .getMany();
  }

  /**
   * Count stuck payouts for the current tenant.
   */
  async countStuckPayouts(olderThanMinutes: number): Promise<number> {
    const cutoffDate = new Date(Date.now() - olderThanMinutes * 60 * 1000);

    return this.createQueryBuilder('payout')
      .andWhere('payout.status IN (:...statuses)', {
        statuses: OPEN_PAYOUT_STATUSES,
      })
      .andWhere('payout.payoutDate < :cutoffDate', { cutoffDate })
      .getCount();
  }

  /**
   * Find stale PENDING / PROCESSING / AWAITING_TRANSFER payouts older than the specified hours.
   * Used by reconciliation jobs.
   */
  async findStalePayouts(olderThanHours: number): Promise<Payout[]> {
    const cutoffDate = new Date();
    cutoffDate.setHours(cutoffDate.getHours() - olderThanHours);

    return this.createQueryBuilder('payout')
      .andWhere('payout.status IN (:...statuses)', {
        statuses: OPEN_PAYOUT_STATUSES,
      })
      .andWhere('payout.payoutDate < :cutoffDate', { cutoffDate })
      .orderBy('payout.payoutDate', 'ASC')
      .getMany();
  }

  /** List payouts waiting for ops to confirm a manual bank transfer. */
  async findAwaitingTransfer(limit = 100): Promise<Payout[]> {
    return this.find({
      where: { status: PayoutStatus.AWAITING_TRANSFER },
      take: limit,
      order: { payoutDate: 'ASC' },
    });
  }
}
