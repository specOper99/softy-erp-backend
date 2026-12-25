import { Column, Entity, Index } from 'typeorm';
import { BaseTenantEntity } from '../../../../common/entities/abstract.entity';

/**
 * Incentive program settings (points rules). Does not move wallet money.
 * Accrual ledger entries are points-only; wallet credit stays Phase 1 money paths.
 */
@Entity('incentives')
@Index(['tenantId', 'id'], { unique: true })
@Index(['tenantId', 'active'])
export class Incentive extends BaseTenantEntity {
  @Column({ type: 'varchar', length: 200 })
  name: string;

  @Column({ type: 'text', nullable: true })
  description: string | null;

  /** Points awarded per completed booking when this program is active. */
  @Column({ name: 'points_per_booking', type: 'int', default: 0 })
  pointsPerBooking: number;

  @Column({ type: 'boolean', default: true })
  active: boolean;
}
