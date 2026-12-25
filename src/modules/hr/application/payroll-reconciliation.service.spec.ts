import type { TestingModule } from '@nestjs/testing';
import { Test } from '@nestjs/testing';
import { createMockMetricsFactory } from '../../../../test/helpers/mock-factories';
import { DistributedLockService } from '../../../common/services/distributed-lock.service';
import { MetricsFactory } from '../../../common/services/metrics.factory';
import type { Payout } from '../../finance/domain/entities/payout.entity';
import { PayoutStatus } from '../../finance/domain/enums/payout-status.enum';
import { PayoutRepository } from '../../finance/infrastructure/payout.repository';
import { TicketingService } from '../../notifications/application/ticketing.service';
import { TenantsService } from '../../tenants/application/tenants.service';
import { PAYMENT_GATEWAY, type PaymentGateway } from './payment-gateway.service';
import { PayrollReconciliationService } from './payroll-reconciliation.service';

describe('PayrollReconciliationService', () => {
  let service: PayrollReconciliationService;
  let payoutRepository: jest.Mocked<PayoutRepository>;
  let _paymentGatewayService: jest.Mocked<PaymentGateway>;
  let ticketingService: jest.Mocked<TicketingService>;
  let tenantsService: jest.Mocked<TenantsService>;
  let distributedLockService: jest.Mocked<DistributedLockService>;

  const mockPayoutRepository = {
    find: jest.fn(),
    count: jest.fn(),
    findStalePayouts: jest.fn(),
    countStuckPayouts: jest.fn(),
  };

  const mockPaymentGatewayService = {
    checkPayoutStatus: jest.fn(),
    triggerPayout: jest.fn(),
  };

  const mockTicketingService = {
    createTicket: jest.fn(),
    isEnabled: jest.fn().mockReturnValue(true),
  };

  const mockTenantsService = {
    findAllForJobs: jest.fn(),
  };

  const mockDistributedLockService = {
    acquire: jest.fn(),
    release: jest.fn(),
    acquireWithRetry: jest.fn(),
    withLock: jest.fn().mockImplementation(async (_key: string, callback: () => Promise<unknown>) => {
      return callback();
    }),
    isLocked: jest.fn(),
  };

  beforeEach(async () => {
    jest.clearAllMocks();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PayrollReconciliationService,
        { provide: PayoutRepository, useValue: mockPayoutRepository },
        { provide: PAYMENT_GATEWAY, useValue: mockPaymentGatewayService },
        { provide: TicketingService, useValue: mockTicketingService },
        { provide: TenantsService, useValue: mockTenantsService },
        { provide: DistributedLockService, useValue: mockDistributedLockService },
        { provide: MetricsFactory, useValue: createMockMetricsFactory() },
      ],
    }).compile();

    service = module.get<PayrollReconciliationService>(PayrollReconciliationService);
    payoutRepository = module.get(PayoutRepository);
    _paymentGatewayService = module.get(PAYMENT_GATEWAY);
    ticketingService = module.get(TicketingService);
    tenantsService = module.get(TenantsService);
    distributedLockService = module.get(DistributedLockService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('reconcileTenant', () => {
    const tenantId = 'tenant-123';

    it('should return empty array when no stale payouts found', async () => {
      mockPayoutRepository.findStalePayouts.mockResolvedValue([]);
      mockPayoutRepository.countStuckPayouts.mockResolvedValue(0);

      const result = await service.reconcileTenant(tenantId);

      expect(result).toEqual([]);
      expect(payoutRepository.findStalePayouts).toHaveBeenCalled();
    });

    it('should detect PENDING_BUT_COMPLETED mismatch', async () => {
      const stalePayout: Partial<Payout> = {
        id: 'payout-1',
        tenantId,
        status: PayoutStatus.PENDING,
        payoutDate: new Date('2020-01-01'),
        metadata: { referenceId: 'REF-123', userId: 'user-1' },
      };

      mockPayoutRepository.findStalePayouts.mockResolvedValue([stalePayout as Payout]);
      mockPayoutRepository.countStuckPayouts.mockResolvedValue(1);
      mockPaymentGatewayService.checkPayoutStatus.mockResolvedValue({
        status: 'COMPLETED',
        transactionReference: 'TXN-ABC',
      });

      const result = await service.reconcileTenant(tenantId);

      expect(result).toHaveLength(1);
      expect(result[0]).toMatchObject({
        payoutId: 'payout-1',
        mismatchType: 'PENDING_BUT_COMPLETED',
        dbStatus: PayoutStatus.PENDING,
        gatewayStatus: 'COMPLETED',
      });
    });

    it('should detect PENDING_BUT_FAILED mismatch', async () => {
      const stalePayout: Partial<Payout> = {
        id: 'payout-2',
        tenantId,
        status: PayoutStatus.PENDING,
        payoutDate: new Date('2020-01-01'),
        metadata: { referenceId: 'REF-FAIL', userId: 'user-2' },
      };

      mockPayoutRepository.findStalePayouts.mockResolvedValue([stalePayout as Payout]);
      mockPayoutRepository.countStuckPayouts.mockResolvedValue(1);
      mockPaymentGatewayService.checkPayoutStatus.mockResolvedValue({
        status: 'FAILED',
      });

      const result = await service.reconcileTenant(tenantId);

      expect(result).toHaveLength(1);
      expect(result[0]!.mismatchType).toBe('PENDING_BUT_FAILED');
    });

    it('should return no mismatch when gateway also shows PENDING', async () => {
      const stalePayout: Partial<Payout> = {
        id: 'payout-3',
        tenantId,
        status: PayoutStatus.PENDING,
        payoutDate: new Date('2020-01-01'),
        metadata: { referenceId: 'REF-PENDING', userId: 'user-3' },
      };

      mockPayoutRepository.findStalePayouts.mockResolvedValue([stalePayout as Payout]);
      mockPayoutRepository.countStuckPayouts.mockResolvedValue(1);
      mockPaymentGatewayService.checkPayoutStatus.mockResolvedValue({
        status: 'PENDING',
      });

      const result = await service.reconcileTenant(tenantId);

      expect(result).toHaveLength(0);
    });
  });

  describe('runNightlyReconciliation', () => {
    it('should skip execution when distributed lock is not acquired', async () => {
      // withLock returns null when lock cannot be acquired
      mockDistributedLockService.withLock.mockResolvedValueOnce(null);

      await service.runNightlyReconciliation();

      expect(distributedLockService.withLock).toHaveBeenCalled();
      expect(tenantsService.findAllForJobs).not.toHaveBeenCalled();
    });

    it('should process all tenants when lock is acquired', async () => {
      // withLock executes the callback and returns result
      mockDistributedLockService.withLock.mockImplementation((_resource, fn) => {
        return fn();
      });

      mockTenantsService.findAllForJobs.mockResolvedValue([
        { id: 'tenant-1', slug: 'tenant-1' },
        { id: 'tenant-2', slug: 'tenant-2' },
      ]);

      mockPayoutRepository.findStalePayouts.mockResolvedValue([]);
      mockPayoutRepository.countStuckPayouts.mockResolvedValue(0);

      await service.runNightlyReconciliation();

      expect(tenantsService.findAllForJobs).toHaveBeenCalled();
    });

    it('should create tickets for mismatches', async () => {
      mockDistributedLockService.withLock.mockImplementation((_resource, fn) => {
        return fn();
      });

      mockTenantsService.findAllForJobs.mockResolvedValue([{ id: 'tenant-1', slug: 'tenant-1' }]);

      const stalePayout: Partial<Payout> = {
        id: 'payout-critical',
        tenantId: 'tenant-1',
        status: PayoutStatus.PENDING,
        payoutDate: new Date('2020-01-01'),
        metadata: { referenceId: 'REF-CRITICAL', userId: 'user-1' },
      };

      mockPayoutRepository.findStalePayouts.mockResolvedValue([stalePayout as Payout]);
      mockPayoutRepository.countStuckPayouts.mockResolvedValue(1);
      mockPaymentGatewayService.checkPayoutStatus.mockResolvedValue({
        status: 'COMPLETED',
      });
      mockTicketingService.createTicket.mockResolvedValue('TICKET-123');

      await service.runNightlyReconciliation();

      expect(ticketingService.createTicket).toHaveBeenCalledWith(
        expect.objectContaining({
          title: expect.stringContaining('PENDING_BUT_COMPLETED'),
          priority: 'critical',
        }),
      );
    });
  });
});
