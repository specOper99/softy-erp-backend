import { EventBus } from '@nestjs/cqrs';
import { getRepositoryToken } from '@nestjs/typeorm';
import type { TestingModule } from '@nestjs/testing';
import { Test } from '@nestjs/testing';
import type { ObjectLiteral, SelectQueryBuilder } from 'typeorm';
import { DataSource } from 'typeorm';
import { mockTenantContext } from '../../../test/helpers/mock-factories';
import { AvailabilityCacheOwnerService } from '../../common/cache/availability-cache-owner.service';
import { CacheUtilsService } from '../../common/cache/cache-utils.service';
import { FlagsService } from '../../common/flags/flags.service';
import { MetricsFactory } from '../../common/services/metrics.factory';
import { AuditService } from '../audit/application/audit.service';
import { CatalogService } from '../catalog/application/catalog.service';
import { FINANCE_POSTING_PORT } from '../finance/application/ports/finance-posting.port';
import { Task } from '../tasks/domain/entities/task.entity';
import type { User } from '../users/domain/entities/user.entity';
import { Role } from '../users/domain/enums/role.enum';
import { BookingFilterDto } from './api/dto';
import { OutboxEvent } from '../../common/entities/outbox-event.entity';
import { BookingRepository } from './infrastructure/booking.repository';
import { ProcessingTypeRepository } from './infrastructure/processing-type.repository';
import { BookingStateMachineService } from './application/booking-state-machine.service';
import { BookingsPricingService } from './application/bookings-pricing.service';
import { BookingsService } from './application/bookings.service';
import { StaffConflictService } from './application/staff-conflict.service';

describe('Bookings Security Test', () => {
  let service: BookingsService;
  let mockQueryBuilder: Partial<SelectQueryBuilder<ObjectLiteral>>;

  beforeEach(async () => {
    mockTenantContext('test-tenant-123');
    mockQueryBuilder = {
      leftJoinAndSelect: jest.fn().mockReturnThis(),
      innerJoin: jest.fn().mockReturnThis(),
      innerJoinAndSelect: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      skip: jest.fn().mockReturnThis(),
      take: jest.fn().mockReturnThis(),
      getMany: jest.fn().mockResolvedValue([]),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        BookingsService,
        {
          provide: BookingRepository,
          useValue: {
            createQueryBuilder: jest.fn().mockReturnValue(mockQueryBuilder),
            create: jest.fn(),
            save: jest.fn(),
            findOne: jest.fn(),
          },
        },
        {
          provide: ProcessingTypeRepository,
          useValue: {
            find: jest.fn().mockResolvedValue([]),
          },
        },
        { provide: CatalogService, useValue: {} },
        { provide: FINANCE_POSTING_PORT, useValue: {} },
        { provide: AuditService, useValue: {} },
        { provide: BookingStateMachineService, useValue: {} },
        { provide: StaffConflictService, useValue: { checkPackageStaffAvailability: jest.fn() } },
        { provide: CacheUtilsService, useValue: { del: jest.fn(), invalidateByPattern: jest.fn() } },
        { provide: AvailabilityCacheOwnerService, useValue: { delAvailability: jest.fn() } },
        { provide: DataSource, useValue: {} },
        { provide: getRepositoryToken(OutboxEvent), useValue: { save: jest.fn() } },
        { provide: EventBus, useValue: {} },
        { provide: BookingsPricingService, useValue: { validate: jest.fn(), calculate: jest.fn() } },
        { provide: FlagsService, useValue: { isEnabled: jest.fn().mockReturnValue(false) } },
        { provide: MetricsFactory, useValue: { getOrCreateCounter: jest.fn().mockReturnValue({ inc: jest.fn() }) } },
      ],
    }).compile();

    service = module.get<BookingsService>(BookingsService);
  });

  it('should filter FIELD_STAFF to only see bookings assigned via tasks', async () => {
    const fieldStaffUser = {
      id: 'user-123',
      role: Role.FIELD_STAFF,
    } as User;

    await service.findAll(new BookingFilterDto(), fieldStaffUser);

    // List path no longer joins tasks (cartesian risk); FIELD_STAFF filter uses EXISTS subquery.
    expect(mockQueryBuilder.leftJoinAndSelect).not.toHaveBeenCalledWith(Task, 'tasks', expect.any(String));

    // Verify EXISTS predicate uses both task_assignees join table and legacy assigned_user_id
    expect(mockQueryBuilder.andWhere).toHaveBeenCalledWith(expect.stringContaining('EXISTS'), {
      userId: fieldStaffUser.id,
    });

    // Verify the predicate includes task_assignees reference
    const andWhereCall = (mockQueryBuilder.andWhere as jest.Mock).mock.calls[0];
    expect(andWhereCall[0]).toMatch(/task_assignees/i);
    expect(andWhereCall[0]).toMatch(/assigned_user_id/i);
    expect(andWhereCall[1]).toEqual({ userId: fieldStaffUser.id });
  });

  it('should NOT filter for ADMIN users', async () => {
    const adminUser = {
      id: 'admin-123',
      role: Role.ADMIN,
    } as User;

    await service.findAll(new BookingFilterDto(), adminUser);

    expect(mockQueryBuilder.innerJoin).not.toHaveBeenCalledWith(
      Task,
      'task',
      'task.bookingId = booking.id AND task.tenantId = booking.tenantId',
    );
  });
});
