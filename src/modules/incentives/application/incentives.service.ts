import { Injectable, NotFoundException, Optional } from '@nestjs/common';
import { EntityManager, MoreThan } from 'typeorm';
import { TenantContextService } from '../../../common/services/tenant-context.service';
import { AuditService } from '../../audit/application/audit.service';
import { Booking } from '../../bookings/domain/entities/booking.entity';
import { BookingStatus } from '../../bookings/domain/enums/booking-status.enum';
import { Role } from '../../users/domain/enums/role.enum';
import { CreateIncentiveDto, IncentiveResponseDto, UpdateIncentiveDto } from '../api/dto/incentive.dto';
import { Incentive } from '../infrastructure/persistence/incentive.entity';
import { IncentiveLedgerEntry } from '../infrastructure/persistence/incentive-ledger-entry.entity';
import { IncentiveLedgerRepository } from '../infrastructure/incentive-ledger.repository';
import { IncentiveRepository } from '../infrastructure/incentive.repository';

export interface IncentiveActor {
  id: string;
  role: Role;
}

@Injectable()
export class IncentivesService {
  constructor(
    private readonly incentiveRepository: IncentiveRepository,
    private readonly ledgerRepository: IncentiveLedgerRepository,
    @Optional() private readonly auditService?: AuditService,
  ) {}

  async list(): Promise<Incentive[]> {
    return this.incentiveRepository.find({ order: { createdAt: 'DESC' } });
  }

  async getOne(id: string): Promise<Incentive> {
    const incentive = await this.incentiveRepository.findOne({ where: { id } });
    if (!incentive) {
      throw new NotFoundException('incentives.not_found');
    }
    return incentive;
  }

  async create(actor: IncentiveActor, dto: CreateIncentiveDto): Promise<Incentive> {
    const incentive = this.incentiveRepository.create({
      name: dto.name,
      description: dto.description ?? null,
      pointsPerBooking: dto.pointsPerBooking,
      active: dto.active ?? true,
    });
    const saved = await this.incentiveRepository.save(incentive);
    await this.auditSafe({
      userId: actor.id,
      action: 'INCENTIVE_CREATED',
      entityName: 'Incentive',
      entityId: saved.id,
      newValues: { name: saved.name, pointsPerBooking: saved.pointsPerBooking },
    });
    return saved;
  }

  async update(actor: IncentiveActor, id: string, dto: UpdateIncentiveDto): Promise<Incentive> {
    const incentive = await this.getOne(id);
    if (dto.name !== undefined) incentive.name = dto.name;
    if (dto.description !== undefined) incentive.description = dto.description ?? null;
    if (dto.pointsPerBooking !== undefined) incentive.pointsPerBooking = dto.pointsPerBooking;
    if (dto.active !== undefined) incentive.active = dto.active;
    const saved = await this.incentiveRepository.save(incentive);
    await this.auditSafe({
      userId: actor.id,
      action: 'INCENTIVE_UPDATED',
      entityName: 'Incentive',
      entityId: saved.id,
      newValues: { ...dto },
    });
    return saved;
  }

  async remove(actor: IncentiveActor, id: string): Promise<void> {
    const incentive = await this.getOne(id);
    await this.incentiveRepository.remove(incentive);
    await this.auditSafe({
      userId: actor.id,
      action: 'INCENTIVE_DELETED',
      entityName: 'Incentive',
      entityId: id,
    });
  }

  /**
   * Accrue points to the ledger only. Must never call wallet/finance services.
   */
  async accruePoints(input: {
    incentiveId: string;
    clientId: string;
    bookingId?: string;
    points: number;
    reason?: string;
  }): Promise<IncentiveLedgerEntry> {
    await this.getOne(input.incentiveId);
    const entry = this.ledgerRepository.create({
      incentiveId: input.incentiveId,
      clientId: input.clientId,
      bookingId: input.bookingId ?? null,
      points: input.points,
      reason: input.reason ?? null,
    });
    return this.ledgerRepository.save(entry);
  }

  /**
   * Awards each active program's `pointsPerBooking` to the client of a completed booking.
   * Repeatable: the unique index keeps one entry per program and booking.
   */
  async accrueForCompletedBooking(bookingId: string, manager: EntityManager): Promise<void> {
    const tenantId = TenantContextService.getTenantIdOrThrow();
    const booking = await manager.findOne(Booking, {
      where: { id: bookingId, tenantId, status: BookingStatus.COMPLETED },
    });
    if (!booking) return;

    const programs = await manager.find(Incentive, {
      where: { tenantId, active: true, pointsPerBooking: MoreThan(0) },
    });
    if (programs.length === 0) return;

    await manager
      .createQueryBuilder()
      .insert()
      .into(IncentiveLedgerEntry)
      .values(
        programs.map((program) => ({
          tenantId,
          incentiveId: program.id,
          clientId: booking.clientId,
          bookingId: booking.id,
          points: program.pointsPerBooking,
          reason: program.name,
        })),
      )
      .orIgnore()
      .execute();
  }

  async listLedger(incentiveId?: string): Promise<IncentiveLedgerEntry[]> {
    return this.ledgerRepository.find({
      where: incentiveId ? { incentiveId } : {},
      order: { createdAt: 'DESC' },
    });
  }

  toResponse(incentive: Incentive): IncentiveResponseDto {
    return {
      id: incentive.id,
      tenantId: incentive.tenantId,
      name: incentive.name,
      description: incentive.description,
      pointsPerBooking: incentive.pointsPerBooking,
      active: incentive.active,
      createdAt: incentive.createdAt,
      updatedAt: incentive.updatedAt,
    };
  }

  toActor(user: { id: string; role: Role }): IncentiveActor {
    return { id: user.id, role: user.role };
  }

  private async auditSafe(entry: {
    userId: string;
    action: string;
    entityName: string;
    entityId: string;
    newValues?: Record<string, unknown>;
  }): Promise<void> {
    if (!this.auditService) return;
    try {
      await this.auditService.log(entry);
    } catch {
      // non-blocking
    }
  }
}
