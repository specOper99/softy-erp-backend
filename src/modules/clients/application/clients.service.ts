import { streamQueryRows } from '../../../common/utils/query-stream.util';
import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { EventBus } from '@nestjs/cqrs';
import { Readable } from 'node:stream';
import { DataSource } from 'typeorm';
import { OutboxEvent } from '../../../common/entities/outbox-event.entity';
import { ExportService } from '../../../common/services/export.service';
import { TenantContextService } from '../../../common/services/tenant-context.service';
import { applyIlikeSearch } from '../../../common/utils/ilike-escape.util';
import { AuditService } from '../../audit/application/audit.service';
import { Booking } from '../../bookings/domain/entities/booking.entity';
import { BookingRepository } from '../../bookings/infrastructure/booking.repository';
import type { StreamableResponse } from '../../bookings/application/types/export.types';
import { CreateClientDto, UpdateClientDto } from '../api/dto';
import { Client } from '../domain/entities/client.entity';
import { ClientCreatedEvent, ClientDeletedEvent, ClientUpdatedEvent } from '../domain/events/client.events';
import { ClientRepository } from '../infrastructure/client.repository';

/**
 * Service for managing clients.
 * Extracted from BookingsService for better separation of concerns.
 */
@Injectable()
export class ClientsService {
  constructor(
    private readonly clientRepository: ClientRepository,
    private readonly bookingRepository: BookingRepository,
    private readonly auditService: AuditService,
    private readonly exportService: ExportService,
    private readonly eventBus: EventBus,
    private readonly dataSource: DataSource,
  ) {}

  async create(dto: CreateClientDto): Promise<Client> {
    const tenantId = TenantContextService.getTenantIdOrThrow();
    const savedClient = await this.dataSource.transaction(async (manager) => {
      const client = manager.create(Client, {
        ...dto,
        tenantId,
      });
      const saved = await manager.save(Client, client);

      await manager.save(OutboxEvent, {
        aggregateId: saved.id,
        aggregateType: 'Client',
        type: 'ClientCreatedEvent',
        tenantId,
        occurredAt: saved.createdAt,
        payload: {
          clientId: saved.id,
          tenantId,
          email: saved.email,
          firstName: saved.name.split(' ')[0] || saved.name,
          lastName: saved.name.split(' ').slice(1).join(' ') || '',
          phone: saved.phone,
          tags: saved.tags ?? [],
          createdAt: saved.createdAt,
        },
      });

      return saved;
    });

    this.eventBus.publish(
      new ClientCreatedEvent(
        savedClient.id,
        tenantId,
        savedClient.email,
        savedClient.name.split(' ')[0] || savedClient.name,
        savedClient.name.split(' ').slice(1).join(' ') || '',
        savedClient.phone,
        savedClient.tags ?? [],
        savedClient.createdAt,
      ),
    );

    return savedClient;
  }

  async findAll(
    query?: { getSkip(): number; getTake(): number; search?: string; includeDeleted?: boolean },
    tags?: string[],
  ): Promise<Client[]> {
    const resolvedQuery = query ?? {
      getSkip: () => 0,
      getTake: () => 20,
    };
    const queryBuilder = this.clientRepository
      .createQueryBuilder('client')
      // Tenant scoping handled by repository
      .orderBy('client.createdAt', 'DESC')
      .skip(resolvedQuery.getSkip())
      .take(resolvedQuery.getTake());

    if (resolvedQuery.includeDeleted) {
      queryBuilder.withDeleted();
    }

    // Text search across name, email, and phone
    if (resolvedQuery.search) {
      const trimmed = resolvedQuery.search.trim();
      if (trimmed.length >= 1) {
        applyIlikeSearch(queryBuilder, ['client.name', 'client.email', 'client.phone', 'client.phone2'], trimmed, {
          phoneColumns: ['client.phone', 'client.phone2'],
        });
      }
    }

    // Filter by tags if provided (JSONB array containment)
    if ((tags?.length ?? 0) > 0) {
      queryBuilder.andWhere('client.tags @> :tags', {
        tags: JSON.stringify(tags),
      });
    }

    return queryBuilder.getMany();
  }

  async findDeleted(limit = 50): Promise<Client[]> {
    return this.clientRepository
      .createQueryBuilder('client')
      .withDeleted()
      .andWhere('client.deletedAt IS NOT NULL')
      .orderBy('client.deletedAt', 'DESC')
      .take(limit)
      .getMany();
  }

  async findById(id: string): Promise<Client> {
    const client = await this.clientRepository.findOne({
      where: { id },
    });
    if (!client) {
      throw new NotFoundException('booking.client_not_found');
    }
    return client;
  }

  async updateTags(id: string, tags: string[]): Promise<Client> {
    const client = await this.findById(id);
    client.tags = tags;
    return this.clientRepository.save(client);
  }

  async update(id: string, dto: UpdateClientDto): Promise<Client> {
    const tenantId = TenantContextService.getTenantIdOrThrow();
    const client = await this.findById(id);
    const oldValues: Record<string, unknown> = {};
    const changes: Record<string, { old: unknown; new: unknown }> = {};

    if (dto.name !== undefined && dto.name !== client.name) {
      changes['name'] = { old: client.name, new: dto.name };
      oldValues.name = client.name;
      client.name = dto.name;
    }
    if (dto.email !== undefined && dto.email !== client.email) {
      changes['email'] = { old: client.email, new: dto.email };
      oldValues.email = client.email;
      client.email = dto.email;
    }
    if (dto.phone !== undefined && dto.phone !== client.phone) {
      changes['phone'] = { old: client.phone, new: dto.phone };
      client.phone = dto.phone;
    }
    if (dto.phone2 !== undefined && dto.phone2 !== client.phone2) {
      changes['phone2'] = { old: client.phone2, new: dto.phone2 };
      client.phone2 = dto.phone2 ?? null;
    }
    if (dto.notes !== undefined && dto.notes !== client.notes) {
      changes['notes'] = { old: client.notes, new: dto.notes };
      client.notes = dto.notes;
    }
    if (dto.tags !== undefined) {
      changes['tags'] = { old: client.tags, new: dto.tags };
      client.tags = dto.tags;
    }
    if (dto.notificationPreferences !== undefined) {
      const mergedNotificationPreferences = {
        ...client.notificationPreferences,
        ...dto.notificationPreferences,
      };
      changes['notificationPreferences'] = {
        old: client.notificationPreferences,
        new: mergedNotificationPreferences,
      };
      client.notificationPreferences = mergedNotificationPreferences;
    }

    const savedClient = await this.dataSource.transaction(async (manager) => {
      const saved = await manager.save(Client, client);

      if (Object.keys(changes).length > 0) {
        await manager.save(OutboxEvent, {
          aggregateId: saved.id,
          aggregateType: 'Client',
          type: 'ClientUpdatedEvent',
          tenantId,
          occurredAt: new Date(),
          payload: {
            clientId: saved.id,
            tenantId,
            changes,
            updatedAt: new Date().toISOString(),
          },
        });
      }

      return saved;
    });

    if (Object.keys(changes).length > 0) {
      this.eventBus.publish(new ClientUpdatedEvent(savedClient.id, tenantId, changes, new Date()));
    }

    await this.auditService.log({
      action: 'UPDATE',
      entityName: 'Client',
      entityId: client.id,
      oldValues,
      newValues: dto as Record<string, unknown>,
    });

    return savedClient;
  }

  async delete(id: string, deletedBy?: string): Promise<void> {
    const tenantId = TenantContextService.getTenantIdOrThrow();
    const client = await this.findById(id);

    const bookingsCount = await this.bookingRepository.count({
      where: { clientId: id }, // tenantId handled by repo
    });

    if (bookingsCount > 0) {
      throw new BadRequestException(
        `Cannot delete client with ${bookingsCount} booking(s). Please reassign or delete bookings first.`,
      );
    }

    const deletedAt = new Date();
    client.deletedBy = deletedBy ?? null;

    await this.dataSource.transaction(async (manager) => {
      await manager.softRemove(Client, client);

      await manager.save(OutboxEvent, {
        aggregateId: client.id,
        aggregateType: 'Client',
        type: 'ClientDeletedEvent',
        tenantId,
        occurredAt: deletedAt,
        payload: {
          clientId: client.id,
          tenantId,
          email: client.email,
          deletedAt: deletedAt.toISOString(),
          deletedBy: deletedBy ?? null,
        },
      });
    });

    this.eventBus.publish(new ClientDeletedEvent(client.id, tenantId, client.email, deletedAt));

    await this.auditService.log({
      action: 'DELETE',
      entityName: 'Client',
      entityId: id,
      oldValues: { name: client.name, email: client.email },
      newValues: { deletedBy: deletedBy ?? null },
    });
  }

  async restore(id: string): Promise<Client> {
    const client = await this.clientRepository.findOneWithDeleted({ where: { id } });
    if (!client?.deletedAt) {
      throw new NotFoundException('booking.client_not_found');
    }

    await this.clientRepository.restore({ id });
    client.deletedAt = null;
    client.deletedBy = null;
    await this.clientRepository.save(client);

    await this.auditService.log({
      action: 'RESTORE',
      entityName: 'Client',
      entityId: id,
      newValues: { restored: true },
    });

    return this.findById(id);
  }

  async getClientExportStream(): Promise<Readable> {
    return streamQueryRows(
      this.clientRepository
        .createQueryBuilder('client')
        .leftJoin(Booking, 'booking', 'booking.clientId = client.id AND booking.tenantId = client.tenantId')
        // tenantId handled by repo
        .select([
          'client.id',
          'client.name',
          'client.email',
          'client.phone',
          'client.phone2',
          'client.notes',
          'client.createdAt',
        ])
        .addSelect('COUNT(booking.id)', 'bookingCount')
        .groupBy('client.id')
        .orderBy('client.createdAt', 'DESC'),
    );
  }

  async exportToCSV(res: StreamableResponse): Promise<void> {
    const stream = await this.getClientExportStream();

    const fields = ['id', 'name', 'email', 'phone', 'phone2', 'notes', 'bookingCount', 'createdAt'];

    // Type for raw stream row from QueryBuilder
    interface ClientExportRow {
      client_id: string;
      client_name: string;
      client_email: string | null;
      client_phone: string | null;
      client_phone2: string | null;
      client_notes: string | null;
      client_created_at: Date;
      bookingCount: string;
    }

    await this.exportService.streamFromStream(
      res,
      stream,
      `clients-export-${new Date().toISOString().split('T')[0]}.csv`,
      fields,
      (row: ClientExportRow) => ({
        id: row.client_id,
        name: row.client_name,
        email: row.client_email || '',
        phone: row.client_phone || '',
        phone2: row.client_phone2 || '',
        notes: row.client_notes || '',
        bookingCount: Number(row.bookingCount) || 0,
        createdAt: row.client_created_at,
      }),
    );
  }
}
