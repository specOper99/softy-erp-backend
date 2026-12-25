import { Column, Entity, Index } from 'typeorm';
import { BaseTenantEntity } from '../../../../common/entities/abstract.entity';

/**
 * Points ledger only — never writes EmployeeWallet / finance transactions.
 */
@Entity('incentive_ledger_entries')
@Index(['tenantId', 'id'], { unique: true })
@Index(['tenantId', 'incentiveId'])
@Index('uq_incentive_ledger_tenant_incentive_booking', ['tenantId', 'incentiveId', 'bookingId'], { unique: true })
@Index(['tenantId', 'clientId'])
export class IncentiveLedgerEntry extends BaseTenantEntity {
  @Column({ name: 'incentive_id', type: 'uuid' })
  incentiveId: string;

  @Column({ name: 'client_id', type: 'uuid' })
  clientId: string;

  @Column({ name: 'booking_id', type: 'uuid', nullable: true })
  bookingId: string | null;

  @Column({ type: 'int' })
  points: number;

  @Column({ type: 'varchar', length: 500, nullable: true })
  reason: string | null;
}
