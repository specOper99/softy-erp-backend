import type { MockRepository } from '../../../../test/helpers/mock-factories';
import { createMockRepository, mockTenantContext } from '../../../../test/helpers/mock-factories';
import { ServicePackage } from '../../catalog/domain/entities/service-package.entity';
import { ProcessingTypeEligibility } from '../../hr/domain/entities/processing-type-eligibility.entity';
import { StaffAvailabilitySlot } from '../../hr/domain/entities/staff-availability-slot.entity';
import { TaskAssignee } from '../../tasks/domain/entities/task-assignee.entity';
import { Task } from '../../tasks/domain/entities/task.entity';
import { User } from '../../users/domain/entities/user.entity';
import { Booking } from '../domain/entities/booking.entity';
import { ProcessingType } from '../domain/entities/processing-type.entity';
import { StaffConflictService } from './staff-conflict.service';

const createRawQueryBuilder = (rows: unknown[]) => {
  return {
    innerJoin: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    andWhere: jest.fn().mockReturnThis(),
    select: jest.fn().mockReturnThis(),
    addSelect: jest.fn().mockReturnThis(),
    getRawMany: jest.fn().mockResolvedValue(rows),
  };
};

describe('StaffConflictService', () => {
  let service: StaffConflictService;
  let servicePackageRepo: MockRepository<ServicePackage>;
  let processingTypeRepo: MockRepository<ProcessingType>;
  let processingTypeEligibilityRepo: MockRepository<ProcessingTypeEligibility>;
  let userRepo: MockRepository<User>;
  let taskAssigneeRepo: MockRepository<TaskAssignee>;
  let taskRepo: MockRepository<Task>;
  let availabilitySlotRepo: MockRepository<StaffAvailabilitySlot>;
  let bookingRepo: MockRepository<Booking>;

  beforeEach(() => {
    servicePackageRepo = createMockRepository<ServicePackage>();
    processingTypeRepo = createMockRepository<ProcessingType>();
    processingTypeEligibilityRepo = createMockRepository<ProcessingTypeEligibility>();
    userRepo = createMockRepository<User>();
    taskAssigneeRepo = createMockRepository<TaskAssignee>();
    taskRepo = createMockRepository<Task>();
    availabilitySlotRepo = createMockRepository<StaffAvailabilitySlot>();
    bookingRepo = createMockRepository<Booking>();

    const repositories = new Map<unknown, { findOne: jest.Mock; find: jest.Mock; createQueryBuilder: jest.Mock }>([
      [ServicePackage, servicePackageRepo],
      [ProcessingType, processingTypeRepo],
      [ProcessingTypeEligibility, processingTypeEligibilityRepo],
      [User, userRepo],
      [TaskAssignee, taskAssigneeRepo],
      [Task, taskRepo],
      [StaffAvailabilitySlot, availabilitySlotRepo],
      [Booking, bookingRepo],
    ]);
    const manager = {
      findOne: (entity: unknown, options: unknown) => repositories.get(entity)!.findOne(options),
      find: (entity: unknown, options: unknown) => repositories.get(entity)!.find(options),
      createQueryBuilder: (entity: unknown, alias: string) => repositories.get(entity)!.createQueryBuilder(alias),
      query: jest.fn((sql: string) => Promise.resolve(sql.includes('FROM tenants') ? [{ timezone: 'UTC' }] : [])),
    };
    service = new StaffConflictService({ manager } as never);
    // Default: no other confirmed bookings
    bookingRepo.createQueryBuilder.mockReturnValue(createRawQueryBuilder([]));
    // Default: no slots configured → falls back to schedule-unaware behaviour
    availabilitySlotRepo.find.mockResolvedValue([]);

    mockTenantContext('tenant-123');
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('returns ok=true when available staff meets required staff count', async () => {
    servicePackageRepo.findOne.mockResolvedValue({
      id: 'pkg-1',
      tenantId: 'tenant-123',
      durationMinutes: 120,
      requiredStaffCount: 2,
    } as ServicePackage);
    processingTypeRepo.find.mockResolvedValue([{ id: 'pt-1' } as ProcessingType, { id: 'pt-2' } as ProcessingType]);
    processingTypeEligibilityRepo.find
      .mockResolvedValueOnce([
        { processingTypeId: 'pt-1' } as ProcessingTypeEligibility,
        { processingTypeId: 'pt-2' } as ProcessingTypeEligibility,
      ])
      .mockResolvedValueOnce([
        { userId: 'u-1' } as ProcessingTypeEligibility,
        { userId: 'u-2' } as ProcessingTypeEligibility,
        { userId: 'u-3' } as ProcessingTypeEligibility,
        { userId: 'u-3' } as ProcessingTypeEligibility,
      ]);
    userRepo.find.mockResolvedValue([{ id: 'u-1' } as User, { id: 'u-2' } as User, { id: 'u-3' } as User]);

    const assigneeQb = createRawQueryBuilder([
      {
        userId: 'u-1',
        eventDate: new Date('2026-05-01T00:00:00.000Z'),
        startTime: '10:30',
        durationMinutes: 60,
      },
    ]);
    const legacyQb = createRawQueryBuilder([]);
    taskAssigneeRepo.createQueryBuilder.mockReturnValue(assigneeQb);
    taskRepo.createQueryBuilder.mockReturnValue(legacyQb);

    const result = await service.checkPackageStaffAvailability({
      packageId: 'pkg-1',
      eventDate: new Date('2026-05-01T00:00:00.000Z'),
      startTime: '10:00',
    });

    expect(result).toEqual({
      ok: true,
      requiredStaffCount: 2,
      eligibleCount: 3,
      busyCount: 1,
      availableCount: 2,
    });
  });

  it('returns ok=false with early exit when eligible staff is below required', async () => {
    servicePackageRepo.findOne.mockResolvedValue({
      id: 'pkg-2',
      tenantId: 'tenant-123',
      durationMinutes: 90,
      requiredStaffCount: 3,
    } as ServicePackage);
    processingTypeRepo.find.mockResolvedValue([{ id: 'pt-1' } as ProcessingType]);
    processingTypeEligibilityRepo.find
      .mockResolvedValueOnce([{ processingTypeId: 'pt-1' } as ProcessingTypeEligibility])
      .mockResolvedValueOnce([
        { userId: 'u-1' } as ProcessingTypeEligibility,
        { userId: 'u-2' } as ProcessingTypeEligibility,
      ]);
    userRepo.find.mockResolvedValue([{ id: 'u-1' } as User, { id: 'u-2' } as User]);

    const result = await service.checkPackageStaffAvailability({
      packageId: 'pkg-2',
      eventDate: new Date('2026-05-01T00:00:00.000Z'),
      startTime: '14:00',
    });

    expect(result).toEqual({
      ok: false,
      requiredStaffCount: 3,
      eligibleCount: 2,
      busyCount: 0,
      availableCount: 2,
    });
    expect(taskAssigneeRepo.createQueryBuilder).not.toHaveBeenCalled();
    expect(taskRepo.createQueryBuilder).not.toHaveBeenCalled();
  });

  it('does not mark user busy when existing booking touches boundary only', async () => {
    servicePackageRepo.findOne.mockResolvedValue({
      id: 'pkg-3',
      tenantId: 'tenant-123',
      durationMinutes: 60,
      requiredStaffCount: 1,
    } as ServicePackage);
    processingTypeRepo.find.mockResolvedValue([{ id: 'pt-1' } as ProcessingType]);
    processingTypeEligibilityRepo.find
      .mockResolvedValueOnce([{ processingTypeId: 'pt-1' } as ProcessingTypeEligibility])
      .mockResolvedValueOnce([{ userId: 'u-9' } as ProcessingTypeEligibility]);
    userRepo.find.mockResolvedValue([{ id: 'u-9' } as User]);

    const assigneeQb = createRawQueryBuilder([
      {
        userId: 'u-9',
        eventDate: new Date('2026-05-01T00:00:00.000Z'),
        startTime: '10:00',
        durationMinutes: 60,
      },
    ]);
    const legacyQb = createRawQueryBuilder([]);
    taskAssigneeRepo.createQueryBuilder.mockReturnValue(assigneeQb);
    taskRepo.createQueryBuilder.mockReturnValue(legacyQb);

    const result = await service.checkPackageStaffAvailability({
      packageId: 'pkg-3',
      eventDate: new Date('2026-05-01T00:00:00.000Z'),
      startTime: '11:00',
    });

    expect(result).toEqual({
      ok: true,
      requiredStaffCount: 1,
      eligibleCount: 1,
      busyCount: 0,
      availableCount: 1,
    });
  });

  describe('staff that other confirmed bookings still need', () => {
    const eventDate = new Date('2026-05-01T00:00:00.000Z');
    const reserved = (startTime: string, requiredStaffCount: number, assignedCount: number) => ({
      packageId: 'pkg-1',
      requiredStaffCount,
      assignedCount: String(assignedCount),
      eventDate,
      startTime,
      durationMinutes: 60,
    });

    const checkWith = (rows: unknown[], staffIds = ['u-1', 'u-2']) => {
      servicePackageRepo.findOne.mockResolvedValue({
        id: 'pkg-1',
        durationMinutes: 120,
        requiredStaffCount: 1,
      } as ServicePackage);
      processingTypeRepo.find.mockResolvedValue([{ id: 'pt-1' } as ProcessingType]);
      processingTypeEligibilityRepo.find.mockResolvedValue(
        staffIds.map((userId) => ({ processingTypeId: 'pt-1', userId }) as ProcessingTypeEligibility),
      );
      userRepo.find.mockResolvedValue(staffIds.map((id) => ({ id }) as User));
      taskAssigneeRepo.createQueryBuilder.mockReturnValue(createRawQueryBuilder([]));
      taskRepo.createQueryBuilder.mockReturnValue(createRawQueryBuilder([]));
      bookingRepo.createQueryBuilder.mockReturnValue(createRawQueryBuilder(rows));
      return service.checkPackageStaffAvailability({ packageId: 'pkg-1', eventDate, startTime: '10:00' });
    };

    it('counts unfilled positions as busy, and filled ones not', async () => {
      expect(await checkWith([reserved('10:30', 2, 0)])).toMatchObject({ ok: false, busyCount: 2 });
      expect(await checkWith([reserved('10:30', 2, 1)])).toMatchObject({ ok: true, busyCount: 1 });
      expect(await checkWith([reserved('10:30', 2, 2)])).toMatchObject({ ok: true, busyCount: 0 });
    });

    it('takes the busiest moment of bookings that follow each other, and the sum of those at the same time', async () => {
      expect(await checkWith([reserved('10:00', 1, 0), reserved('11:00', 1, 0)])).toMatchObject({ busyCount: 1 });
      expect(await checkWith([reserved('10:00', 1, 0), reserved('10:30', 1, 0)])).toMatchObject({ busyCount: 2 });
      expect(await checkWith([reserved('09:00', 1, 0), reserved('12:00', 1, 0)])).toMatchObject({ busyCount: 0 });
    });
  });
});
