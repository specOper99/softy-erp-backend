import { Column, Entity, Index } from 'typeorm';
import { BaseTenantEntity } from '../../../../common/entities/abstract.entity';

export enum ReviewStatus {
  PENDING = 'PENDING',
  APPROVED = 'APPROVED',
  REJECTED = 'REJECTED',
}

@Entity('reviews')
@Index(['tenantId', 'id'], { unique: true })
@Index(['tenantId', 'packageId', 'status'])
@Index(['tenantId', 'clientId'])
@Index(['tenantId', 'bookingId'])
export class Review extends BaseTenantEntity {
  @Column({ name: 'client_id', type: 'uuid' })
  clientId: string;

  @Column({ name: 'booking_id', type: 'uuid' })
  bookingId: string;

  @Column({ name: 'package_id', type: 'uuid' })
  packageId: string;

  @Column({ type: 'int' })
  rating: number;

  @Column({ type: 'text' })
  comment: string;

  @Column({
    type: 'enum',
    enum: ReviewStatus,
    enumName: 'reviews_status_enum',
    default: ReviewStatus.PENDING,
  })
  status: ReviewStatus;
}
