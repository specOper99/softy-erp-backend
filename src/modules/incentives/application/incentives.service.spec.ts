import { NotFoundException } from '@nestjs/common';
import { Test, type TestingModule } from '@nestjs/testing';
import { TenantContextService } from '../../../common/services/tenant-context.service';
import { AuditService } from '../../audit/application/audit.service';
import { Role } from '../../users/domain/enums/role.enum';
import { Incentive } from '../domain/entities/incentive.entity';
import { IncentiveLedgerRepository } from '../infrastructure/incentive-ledger.repository';
import { IncentiveRepository } from '../infrastructure/incentive.repository';
import { IncentivesService, type IncentiveActor } from './incentives.service';

describe('IncentivesService', () => {
  let service: IncentivesService;
  let repository: jest.Mocked<IncentiveRepository>;
  let ledgerRepository: jest.Mocked<IncentiveLedgerRepository>;
  const tenantId = '11111111-1111-1111-1111-111111111111';
  const admin: IncentiveActor = { id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', role: Role.ADMIN };

  beforeEach(async () => {
    repository = {
      create: jest.fn((dto) => Object.assign(new Incentive(), dto, { id: 'inc-1', tenantId })),
      save: jest.fn(async (entity) => entity),
      find: jest.fn(),
      findOne: jest.fn(),
      remove: jest.fn(async (entity) => entity),
    } as unknown as jest.Mocked<IncentiveRepository>;

    ledgerRepository = {
      create: jest.fn((dto) => ({ ...dto, id: 'led-1', tenantId })),
      save: jest.fn(async (entity) => entity),
      find: jest.fn(),
    } as unknown as jest.Mocked<IncentiveLedgerRepository>;

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        IncentivesService,
        { provide: IncentiveRepository, useValue: repository },
        { provide: IncentiveLedgerRepository, useValue: ledgerRepository },
        { provide: AuditService, useValue: { log: jest.fn() } },
      ],
    }).compile();

    service = module.get(IncentivesService);
  });

  it('creates incentive settings without touching wallet', async () => {
    const result = await TenantContextService.run(tenantId, () =>
      service.create(admin, {
        name: 'Loyalty',
        pointsPerBooking: 10,
        active: true,
      }),
    );
    expect(result.name).toBe('Loyalty');
    expect(result.pointsPerBooking).toBe(10);
    expect(repository.save).toHaveBeenCalled();
  });

  it('accrues points to ledger only', async () => {
    repository.findOne.mockResolvedValue(Object.assign(new Incentive(), { id: 'inc-1', tenantId, name: 'Loyalty' }));
    const entry = await TenantContextService.run(tenantId, () =>
      service.accruePoints({
        incentiveId: 'inc-1',
        clientId: 'cccccccc-cccc-cccc-cccc-cccccccccccc',
        bookingId: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
        points: 10,
        reason: 'booking completed',
      }),
    );
    expect(entry.points).toBe(10);
    expect(ledgerRepository.save).toHaveBeenCalled();
  });

  it('throws when incentive missing', async () => {
    repository.findOne.mockResolvedValue(null);
    await expect(TenantContextService.run(tenantId, () => service.getOne('missing'))).rejects.toThrow(
      NotFoundException,
    );
  });
});
