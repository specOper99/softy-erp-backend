import { getQueueToken } from '@nestjs/bullmq';
import type { TestingModule } from '@nestjs/testing';
import { Test } from '@nestjs/testing';
import { getDataSourceToken } from '@nestjs/typeorm';
import { createMockQueue, createMockRepository } from '../../../../test/helpers/mock-factories';
import { MetricsFactory } from '../../../common/services/metrics.factory';
import { TenantContextService } from '../../../common/services/tenant-context.service';
import type { AuditLog } from '../domain/entities';
import { AuditLogRepository } from '../infrastructure/audit-log.repository';
import { AuditService } from './audit.service';

describe('AuditService', () => {
  let service: AuditService;
  let auditQueue: ReturnType<typeof createMockQueue>;

  const mockRepository = createMockRepository<AuditLog>();

  const mockQueue = createMockQueue();
  const mockCounter = {
    inc: jest.fn(),
  };

  const mockMetricsFactory = {
    getOrCreateCounter: jest.fn().mockReturnValue(mockCounter),
  };

  beforeEach(async () => {
    const mockDataSource = {
      transaction: jest.fn().mockImplementation(async (cb: (manager: unknown) => unknown) => cb({})),
    };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AuditService,
        {
          provide: AuditLogRepository,
          useValue: mockRepository,
        },
        {
          provide: getQueueToken('audit-queue'),
          useValue: mockQueue,
        },
        {
          provide: MetricsFactory,
          useValue: mockMetricsFactory,
        },
        {
          provide: getDataSourceToken(),
          useValue: mockDataSource,
        },
      ],
    }).compile();

    service = module.get<AuditService>(AuditService);
    auditQueue = module.get(getQueueToken('audit-queue'));
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('log', () => {
    const logData = {
      action: 'CREATE',
      entityName: 'User',
      entityId: 'user-123',
      notes: 'Test log',
    };
    const testTenantId = 'tenant-123';

    beforeEach(() => {
      jest.spyOn(TenantContextService, 'getTenantIdOrThrow').mockReturnValue(testTenantId);
      jest.clearAllMocks();
    });

    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('should enqueue log job to audit queue', async () => {
      await service.log(logData);

      expect(auditQueue.add).toHaveBeenCalledWith(
        'log',
        expect.objectContaining({
          ...logData,
          tenantId: testTenantId,
        }),
        expect.any(Object),
      );
    });

    it('should sanitize PII before enqueueing', async () => {
      const sensitiveData = {
        action: 'UPDATE',
        entityName: 'Client',
        entityId: 'client-1',
        oldValues: { email: 'test@example.com', phone: '1234567890' },
        newValues: {
          email: 'new@example.com',
          password: 'plain',
          nested: { ssn: '1234' },
        },
      };

      await service.log(sensitiveData);

      expect(auditQueue.add).toHaveBeenCalledWith(
        'log',
        expect.objectContaining({
          oldValues: { email: '***MASKED***', phone: '***MASKED***' },
          newValues: {
            email: '***MASKED***',
            password: '***MASKED***',
            nested: { ssn: '***MASKED***' },
          },
        }),
        expect.any(Object),
      );
    });

    it('keeps dates readable', async () => {
      await service.log({ ...logData, newValues: { eventDate: new Date('2026-05-10T10:00:00Z') } });

      expect(auditQueue.add).toHaveBeenCalledWith(
        'log',
        expect.objectContaining({ newValues: { eventDate: '2026-05-10T10:00:00.000Z' } }),
        expect.any(Object),
      );
    });

    it('fills in who is signed in, unless the caller names someone', async () => {
      jest.spyOn(TenantContextService, 'getCurrentUserIdOrNull').mockReturnValue('user-1');

      await service.log(logData);
      await service.log({ ...logData, userId: 'user-2' });

      const recorded = auditQueue.add.mock.calls.map(([, data]) => (data as { userId?: string }).userId);
      expect(recorded).toEqual(['user-1', 'user-2']);
    });

    it('should handle queue errors gracefully', async () => {
      auditQueue.add.mockRejectedValue(new Error('Queue Error'));
      // Should not throw
      await expect(service.log(logData)).resolves.not.toThrow();

      expect(mockCounter.inc).toHaveBeenCalledWith({ tenant_id: testTenantId, stage: 'queue' });
    });

    it('should record metrics when both queue and sync write fail', async () => {
      auditQueue.add.mockRejectedValue(new Error('Queue Error'));
      mockRepository.save.mockRejectedValue(new Error('DB Error'));

      await expect(service.log(logData)).resolves.not.toThrow();

      expect(mockCounter.inc).toHaveBeenCalledWith({ tenant_id: testTenantId, stage: 'queue' });
      expect(mockCounter.inc).toHaveBeenCalledWith({ tenant_id: testTenantId, stage: 'sync' });
    });
  });
});
