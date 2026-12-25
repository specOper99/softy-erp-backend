import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { type FindOperator, type FindOptionsOrder, type FindOptionsWhere, LessThan, Raw, Repository } from 'typeorm';
import { BUSINESS_CONSTANTS } from '../constants/business.constants';
import { DistributedLockService } from './distributed-lock.service';
import { toErrorMessage } from '../utils/error.util';
import { Booking } from '../../modules/bookings/domain/entities/booking.entity';
import { Client } from '../../modules/clients/domain/entities/client.entity';
import { Profile } from '../../modules/hr/domain/entities/profile.entity';

type SoftDeletable = { id: string; deletedAt: Date | null };

/** Finance history and tasks keep a booking row alive (docs/SOFT_DELETE_POLICY.md). */
const PURGEABLE_BOOKING = Raw(
  (id) => `NOT EXISTS (SELECT 1 FROM "transactions" x WHERE x."booking_id" = ${id})
    AND NOT EXISTS (SELECT 1 FROM "invoices" x WHERE x."booking_id" = ${id})
    AND NOT EXISTS (SELECT 1 FROM "tasks" x WHERE x."booking_id" = ${id})`,
);
const PURGEABLE_CLIENT = Raw((id) => `NOT EXISTS (SELECT 1 FROM "bookings" x WHERE x."client_id" = ${id})`);

/**
 * System retention sweeper (cross-tenant by design). Hard-purges soft-deleted
 * Client / Profile / Booking rows past the retention window. Bookings with
 * finance history or tasks are skipped so ledger immutability holds.
 */
@Injectable()
export class SoftDeleteRetentionService {
  private readonly logger = new Logger(SoftDeleteRetentionService.name);

  constructor(
    @InjectRepository(Client)
    private readonly clientRepository: Repository<Client>,
    @InjectRepository(Profile)
    private readonly profileRepository: Repository<Profile>,
    @InjectRepository(Booking)
    private readonly bookingRepository: Repository<Booking>,
    private readonly distributedLockService: DistributedLockService,
  ) {}

  @Cron(CronExpression.EVERY_DAY_AT_3AM)
  async sweepExpired(): Promise<void> {
    const result = await this.distributedLockService.withLock(
      'soft-delete-retention-sweeper',
      async () => this.processBatch(),
      { ttl: 600_000 },
    );

    if (result === null) {
      this.logger.debug('Skipping soft-delete retention sweeper: lock held');
    }
  }

  async processBatch(): Promise<{ clients: number; profiles: number; bookings: number }> {
    const cutoff = new Date();
    cutoff.setUTCDate(cutoff.getUTCDate() - BUSINESS_CONSTANTS.SOFT_DELETE.RETENTION_DAYS);
    const limit = BUSINESS_CONSTANTS.SOFT_DELETE.SWEEPER_BATCH_SIZE;

    // Bookings first: a client can only go once none of its bookings is left.
    const bookings = await this.purgeExpired(this.bookingRepository, 'booking', cutoff, limit, PURGEABLE_BOOKING);
    const clients = await this.purgeExpired(this.clientRepository, 'client', cutoff, limit, PURGEABLE_CLIENT);
    const profiles = await this.purgeExpired(this.profileRepository, 'profile', cutoff, limit);

    if (clients + profiles + bookings > 0) {
      this.logger.warn(`Soft-delete retention purged clients=${clients} profiles=${profiles} bookings=${bookings}`);
    }

    return { clients, profiles, bookings };
  }

  /** Rows that must stay are left out in SQL, so they never fill the batch and block newer rows. */
  private async purgeExpired<T extends SoftDeletable>(
    repository: Repository<T>,
    label: string,
    cutoff: Date,
    limit: number,
    purgeable?: FindOperator<string>,
  ): Promise<number> {
    const rows = await repository.find({
      where: { deletedAt: LessThan(cutoff), ...(purgeable ? { id: purgeable } : {}) } as FindOptionsWhere<T>,
      withDeleted: true,
      order: { deletedAt: 'ASC' } as FindOptionsOrder<T>,
      take: limit,
    });

    let purged = 0;
    for (const row of rows) {
      try {
        await repository.remove(row);
        purged += 1;
      } catch (error: unknown) {
        this.logger.error(`Failed hard-delete ${label} ${row.id}: ${toErrorMessage(error)}`);
      }
    }
    return purged;
  }
}
