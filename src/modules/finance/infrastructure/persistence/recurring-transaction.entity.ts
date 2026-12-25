import { Column, Entity, Index } from 'typeorm';
import { MoneyColumn } from '../../../../common/decorators/column.decorators';
import { BaseTenantEntity } from '../../../../common/entities/abstract.entity';
import { Currency } from '../../domain/enums/currency.enum';
import { TransactionType } from '../../domain/enums/transaction-type.enum';

export enum RecurringFrequency {
  DAILY = 'DAILY',
  WEEKLY = 'WEEKLY',
  BIWEEKLY = 'BIWEEKLY',
  MONTHLY = 'MONTHLY',
  QUARTERLY = 'QUARTERLY',
  YEARLY = 'YEARLY',
}

export enum RecurringStatus {
  ACTIVE = 'ACTIVE',
  PAUSED = 'PAUSED',
  COMPLETED = 'COMPLETED',
  CANCELLED = 'CANCELLED',
  FAILED = 'FAILED',
}

@Entity('recurring_transactions')
@Index(['tenantId', 'id'], { unique: true })
@Index(['tenantId', 'status'])
@Index(['tenantId', 'nextRunDate'])
export class RecurringTransaction extends BaseTenantEntity {
  @Column({ type: 'varchar' })
  name: string;

  @Column({
    type: 'enum',
    enum: TransactionType,
  })
  type: TransactionType;

  /**
   * Recurring transaction amount.
   * Transformer ensures type safety (PostgreSQL returns strings).
   */
  @MoneyColumn('amount', { nullable: false })
  amount: number;

  @Column({
    type: 'enum',
    enum: Currency,
    default: Currency.IQD,
  })
  currency: Currency;

  @Column({ type: 'varchar', nullable: true })
  category: string;

  @Column({ type: 'varchar', nullable: true })
  department: string;

  @Column({ type: 'text', nullable: true })
  description: string;

  @Column({
    type: 'enum',
    enum: RecurringFrequency,
  })
  frequency: RecurringFrequency;

  @Column({ type: 'int', default: 1 })
  interval: number;

  // `date` columns are 'YYYY-MM-DD' strings at runtime: calendar dates, with no time or timezone.
  @Column({ name: 'start_date', type: 'date' })
  startDate: string;

  @Column({ name: 'end_date', type: 'date', nullable: true })
  endDate: string | null;

  @Column({ name: 'next_run_date', type: 'date' })
  nextRunDate: string;

  @Column({ name: 'last_run_date', type: 'date', nullable: true })
  lastRunDate: string | null;

  @Column({ name: 'run_count', type: 'int', default: 0 })
  runCount: number;

  @Column({ name: 'max_occurrences', type: 'int', nullable: true })
  maxOccurrences: number | null;

  @Column({
    type: 'enum',
    enum: RecurringStatus,
    default: RecurringStatus.ACTIVE,
  })
  status: RecurringStatus;

  @Column({ name: 'notify_before_days', type: 'int', default: 0 })
  notifyBeforeDays: number;

  @Column({ name: 'failure_count', type: 'int', default: 0 })
  failureCount: number;

  @Column({ name: 'last_error', type: 'text', nullable: true })
  lastError: string | undefined;

  /** RFC 5545 mirror of `frequency` + `interval`, for interchange only. See `rrule-helper.ts`. */
  @Column({ name: 'rrule_string', type: 'text', nullable: true })
  rruleString: string | null;
}
