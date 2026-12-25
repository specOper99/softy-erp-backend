import type { TestingModule } from '@nestjs/testing';
import { Test } from '@nestjs/testing';
import { DataSource, type EntityManager } from 'typeorm';
import { TENANT_REPO_PAYOUT } from '../../../common/constants/tenant-repo.tokens';
import { DistributedLockService } from '../../../common/services/distributed-lock.service';
import { TenantContextService } from '../../../common/services/tenant-context.service';
import { PAYMENT_GATEWAY } from '../../hr/application/payment-gateway.service';
import { TenantsService } from '../../tenants/application/tenants.service';
import { Payout } from '../domain/entities/payout.entity';
import { PayoutStatus } from '../domain/enums/payout-status.enum';
import { FinanceService } from './finance.service';
import { PayoutRelayService } from './payout-relay.service';
import { WalletService } from './wallet.service';

describe('PayoutRelayService', () => {
  let service: PayoutRelayService;

  const mockPayout = {
    id: 'payout-123',
    tenantId: 'tenant-123',
    amount: 1000,
    commissionAmount: 50,
    status: PayoutStatus.PENDING,
    metadata: {
      userId: 'user-123',
      employeeName: 'John Doe',
      bankAccount: '1234567890',
      referenceId: 'ref-123',
    },
    notes: '',
  };

  const mockPayoutRepository = {
    find: jest.fn().mockResolvedValue([mockPayout]),
    findOne: jest.fn(),
    update: jest.fn(),
  };

  const mockManager = {
    update: jest.fn(),
    find: jest.fn(),
  };

  const mockPaymentGatewayService = {
    triggerPayout: jest.fn().mockResolvedValue({ success: true, transactionReference: 'TXN-1' }),
    confirmTransfer: jest.fn().mockResolvedValue({ status: 'COMPLETED', transactionReference: 'BANK-1' }),
  };

  const mockWalletService = {
    refundPayableBalance: jest.fn().mockResolvedValue({}),
  };

  const mockFinanceService = {
    createTransactionWithManager: jest.fn().mockResolvedValue({}),
    notifyTransactionCreated: jest.fn().mockResolvedValue(undefined),
  };

  const mockDataSource = {
    query: jest.fn().mockResolvedValue([{ locked: true }]),
    createQueryRunner: jest.fn(),
  };

  const mockDistributedLockService = {
    withLock: jest.fn().mockImplementation(async (_key: string, callback: () => Promise<unknown>) => callback()),
  };

  const mockTenantsService = {
    findAllForJobs: jest.fn().mockResolvedValue([{ id: 'tenant-123' }]),
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PayoutRelayService,
        { provide: TENANT_REPO_PAYOUT, useValue: mockPayoutRepository },
        { provide: PAYMENT_GATEWAY, useValue: mockPaymentGatewayService },
        { provide: WalletService, useValue: mockWalletService },
        { provide: FinanceService, useValue: mockFinanceService },
        { provide: DataSource, useValue: mockDataSource },
        { provide: DistributedLockService, useValue: mockDistributedLockService },
        { provide: TenantsService, useValue: mockTenantsService },
      ],
    }).compile();

    service = module.get<PayoutRelayService>(PayoutRelayService);

    jest.clearAllMocks();
    mockPayout.status = PayoutStatus.PENDING;
    mockPayout.notes = '';
    mockPayoutRepository.find.mockImplementation(async ({ where }: { where: { status: PayoutStatus } }) =>
      where.status === PayoutStatus.PENDING ? [mockPayout] : [],
    );
    mockPayoutRepository.findOne.mockResolvedValue(mockPayout);
    mockPayoutRepository.update.mockResolvedValue({ affected: 1 });
    mockManager.update.mockResolvedValue({ affected: 1 });
    mockManager.find.mockResolvedValue([]);
    jest
      .spyOn(service['tenantTx'], 'run')
      .mockImplementation(async (work: (manager: EntityManager) => Promise<unknown>) =>
        work(mockManager as unknown as EntityManager),
      );
    mockPaymentGatewayService.triggerPayout.mockResolvedValue({ success: true, transactionReference: 'TXN-1' });
    jest.spyOn(TenantContextService, 'run').mockImplementation((_, cb) => cb());
  });

  describe('processPendingPayouts', () => {
    it('should process pending payouts successfully', async () => {
      await service.processPendingPayouts();

      expect(mockTenantsService.findAllForJobs).toHaveBeenCalled();
      expect(mockPayoutRepository.find).toHaveBeenCalled();
      expect(mockPaymentGatewayService.triggerPayout).toHaveBeenCalledWith({
        employeeName: 'John Doe',
        bankAccount: '1234567890',
        amount: 1000,
        referenceId: 'ref-123',
      });
      expect(mockFinanceService.createTransactionWithManager).toHaveBeenCalledWith(
        mockManager,
        expect.objectContaining({ payoutId: 'payout-123', idempotencyKey: 'payout:payout-123' }),
      );
    });

    it('does not call the gateway for a payout another worker claimed', async () => {
      mockPayoutRepository.update.mockResolvedValueOnce({ affected: 0 });

      await service.processPendingPayouts();

      expect(mockPaymentGatewayService.triggerPayout).not.toHaveBeenCalled();
    });

    it('pays nobody once the job lock is lost', async () => {
      await service.processBatch(AbortSignal.abort());

      expect(mockPaymentGatewayService.triggerPayout).not.toHaveBeenCalled();
    });

    it('should handle gateway failure', async () => {
      mockPaymentGatewayService.triggerPayout.mockResolvedValueOnce({ success: false, error: 'Fail' });

      await service.processPendingPayouts();

      expect(mockManager.update).toHaveBeenCalledWith(
        Payout,
        { id: 'payout-123', tenantId: 'tenant-123', status: PayoutStatus.PROCESSING },
        expect.objectContaining({ status: PayoutStatus.FAILED }),
      );
      expect(mockWalletService.refundPayableBalance).toHaveBeenCalledWith(mockManager, 'user-123', 50);
      expect(mockFinanceService.createTransactionWithManager).not.toHaveBeenCalled();
    });

    it('should fail if metadata is missing', async () => {
      mockPayoutRepository.findOne.mockResolvedValueOnce({ ...mockPayout, metadata: null });

      await service.processPendingPayouts();

      expect(mockPaymentGatewayService.triggerPayout).not.toHaveBeenCalled();
    });

    it('does not process payouts owned by another tenant', async () => {
      // TenantAwareRepository scopes find by tenantId; cross-tenant rows are invisible.
      mockTenantsService.findAllForJobs.mockResolvedValueOnce([{ id: 'tenant-123' }]);
      mockPayoutRepository.find.mockResolvedValue([]);

      await service.processBatch();

      expect(mockPayoutRepository.find).toHaveBeenCalled();
      expect(mockPaymentGatewayService.triggerPayout).not.toHaveBeenCalled();
    });

    it('marks payout AWAITING_TRANSFER when gateway returns awaitingTransfer', async () => {
      mockPaymentGatewayService.triggerPayout.mockResolvedValueOnce({
        success: true,
        awaitingTransfer: true,
        transactionReference: 'MANUAL_INTENT_ref-123',
      });

      await service.processPendingPayouts();

      expect(mockManager.update).toHaveBeenCalledWith(
        Payout,
        { id: 'payout-123', tenantId: 'tenant-123', status: PayoutStatus.PROCESSING },
        expect.objectContaining({ status: PayoutStatus.AWAITING_TRANSFER }),
      );
      expect(mockFinanceService.createTransactionWithManager).not.toHaveBeenCalled();
    });
  });

  describe('confirmManualBankTransfer', () => {
    it('completes an AWAITING_TRANSFER payout with bank reference', async () => {
      const awaiting = {
        ...mockPayout,
        status: PayoutStatus.AWAITING_TRANSFER,
        notes: '',
      };
      mockPayoutRepository.findOne
        .mockResolvedValueOnce(awaiting)
        .mockResolvedValueOnce({ ...awaiting, status: PayoutStatus.COMPLETED });

      const result = await service.confirmManualBankTransfer('payout-123', 'BANK-REF-9');

      expect(result.status).toBe(PayoutStatus.COMPLETED);
      expect(mockFinanceService.createTransactionWithManager).toHaveBeenCalled();
    });

    it('posts nothing when another request confirmed the payout first', async () => {
      mockPayoutRepository.findOne.mockResolvedValueOnce({ ...mockPayout, status: PayoutStatus.AWAITING_TRANSFER });
      mockManager.update.mockResolvedValueOnce({ affected: 0 });

      await expect(service.confirmManualBankTransfer('payout-123', 'BANK-REF-9')).rejects.toThrow(
        'finance.payout_already_processed',
      );
      expect(mockFinanceService.createTransactionWithManager).not.toHaveBeenCalled();
    });

    it('rejects confirm when payout is not AWAITING_TRANSFER', async () => {
      mockPayoutRepository.findOne.mockResolvedValueOnce({
        ...mockPayout,
        status: PayoutStatus.PENDING,
      });

      await expect(service.confirmManualBankTransfer('payout-123', 'BANK-REF-9')).rejects.toThrow(
        /only AWAITING_TRANSFER/,
      );
    });
  });
});
