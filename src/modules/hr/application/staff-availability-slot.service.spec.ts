import { BadRequestException } from '@nestjs/common';
import { mockTenantContext } from '../../../../test/helpers/mock-factories';
import { StaffAvailabilitySlotService } from './staff-availability-slot.service';

describe('StaffAvailabilitySlotService', () => {
  // The driver returns `date` columns as text although the entity types them as Date.
  const stored = {
    id: 'slot-1',
    userId: 'user-1',
    dayOfWeek: 1,
    startTime: '09:00',
    endTime: '17:00',
    effectiveFrom: '2032-01-01',
    effectiveTo: '2032-01-31',
  };
  const dto = { userId: 'user-1', dayOfWeek: 1, startTime: '10:00', endTime: '12:00' };

  let service: StaffAvailabilitySlotService;

  beforeEach(() => {
    mockTenantContext('tenant-1');
    const repo = {
      find: jest.fn().mockResolvedValue([stored]),
      findOne: jest.fn().mockResolvedValue({ ...stored }),
      create: jest.fn((slot: unknown) => slot),
      save: jest.fn((slot: unknown) => Promise.resolve(slot)),
    };
    service = new StaffAvailabilitySlotService(repo as never, { delAvailabilityForTenant: jest.fn() } as never);
  });

  it('compares date ranges with slots loaded from the database', async () => {
    await expect(service.create({ ...dto, effectiveFrom: '2032-01-31' })).rejects.toThrow(BadRequestException);
    await expect(service.create({ ...dto, effectiveFrom: '2032-02-01' })).resolves.toMatchObject({ userId: 'user-1' });
  });

  it('validates a new end date against the stored start date', async () => {
    await expect(service.update('slot-1', { effectiveTo: '2031-12-31' })).rejects.toThrow(
      'hr.availability_slot_effective_to_before_from',
    );
  });
});
