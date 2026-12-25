import type { Logger } from '@nestjs/common';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { EventBus } from '@nestjs/cqrs';
import type { TestingModule } from '@nestjs/testing';
import { Test } from '@nestjs/testing';
import { DataSource, type EntityManager } from 'typeorm';
import type { MockRepository } from '../../../../test/helpers/mock-factories';
import {
  createMockEmployeeWallet,
  createMockTenantAwareRepository,
  mockTenantContext,
} from '../../../../test/helpers/mock-factories';
import { CursorPaginationDto } from '../../../common/dto/cursor-pagination.dto';
import { DomainEventsCollector } from '../../../common/utils/domain-events.collector';
import { CursorPaginationHelper } from '../../../common/utils/cursor-pagination.helper';
import { EmployeeWallet } from '../domain/entities/employee-wallet.entity';
import { WalletBalanceUpdatedEvent } from '../domain/events/wallet-balance-updated.event';
import { WalletRepository } from '../infrastructure/wallet.repository';
import { WalletService } from './wallet.service';

function createTxManager(overrides: Partial<EntityManager> = {}): EntityManager {
  return {
    queryRunner: { isTransactionActive: true, data: {} },
    findOne: jest.fn(),
    create: jest.fn().mockImplementation((_entity, data) => data),
    save: jest.fn().mockImplementation((wallet) => Promise.resolve(wallet)),
    ...overrides,
  } as unknown as EntityManager;
}

describe('WalletService', () => {
  let service: WalletService;
  let mockWalletRepository: MockRepository<EmployeeWallet>;
  let mockEventBus: { publish: jest.Mock };
  let mockDataSource: { transaction: jest.Mock };

  const mockTenantId = 'tenant-1';
  const mockUserId = 'user-1';
  const mockWallet = createMockEmployeeWallet({
    id: 'wallet-1',
    userId: mockUserId,
    tenantId: mockTenantId,
  }) as unknown as EmployeeWallet;

  beforeEach(async () => {
    mockTenantContext(mockTenantId);
    mockWalletRepository = createMockTenantAwareRepository<EmployeeWallet>();
    mockEventBus = { publish: jest.fn() };
    mockDataSource = {
      transaction: jest.fn().mockImplementation(async (cb: (m: EntityManager) => Promise<unknown>) => {
        const manager = createTxManager({
          findOne: jest.fn().mockResolvedValue(mockWallet),
        });
        return cb(manager);
      }),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        WalletService,
        {
          provide: WalletRepository,
          useValue: mockWalletRepository,
        },
        {
          provide: EventBus,
          useValue: mockEventBus,
        },
        {
          provide: DataSource,
          useValue: mockDataSource,
        },
      ],
    }).compile();

    service = module.get<WalletService>(WalletService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('getOrCreateWallet', () => {
    it('should run inside a DataSource transaction with manager lock path', async () => {
      const result = await service.getOrCreateWallet(mockUserId);

      expect(mockDataSource.transaction).toHaveBeenCalled();
      expect(result).toEqual(mockWallet);
    });
  });

  describe('getWalletByUserId', () => {
    it('should return wallet by user id', async () => {
      mockWalletRepository.findOne.mockResolvedValue(mockWallet);

      const result = await service.getWalletByUserId(mockUserId);

      expect(result).toEqual(mockWallet);
      expect(mockWalletRepository.findOne).toHaveBeenCalledWith({
        where: { userId: mockUserId },
        relations: ['user'],
      });
    });

    it('should return null if not found', async () => {
      mockWalletRepository.findOne.mockResolvedValue(null);

      const result = await service.getWalletByUserId(mockUserId);

      expect(result).toBeNull();
    });
  });

  describe('getWalletById', () => {
    it('uses TenantAwareRepository (ALS tenant scope)', async () => {
      mockWalletRepository.findOne.mockResolvedValue(mockWallet);

      const result = await service.getWalletById('wallet-1');

      expect(result).toEqual(mockWallet);
      expect(mockWalletRepository.findOne).toHaveBeenCalledWith({
        where: { id: 'wallet-1' },
        relations: ['user'],
      });
    });

    it('returns null for unknown/cross-tenant id', async () => {
      mockWalletRepository.findOne.mockResolvedValue(null);

      await expect(service.getWalletById('other-tenant-wallet')).resolves.toBeNull();
    });
  });

  describe('getAllWallets', () => {
    it('should return all wallets', async () => {
      mockWalletRepository.find.mockResolvedValue([mockWallet]);

      const result = await service.getAllWallets();

      expect(result).toEqual([mockWallet]);
      expect(mockWalletRepository.find).toHaveBeenCalledWith({
        relations: ['user'],
        skip: 0,
        take: 20,
      });
    });
  });

  describe('getOrCreateWalletWithManager', () => {
    it('should return existing wallet if found (locked)', async () => {
      const manager = createTxManager({
        findOne: jest.fn().mockResolvedValue(mockWallet),
      });

      const result = await service.getOrCreateWalletWithManager(manager, mockUserId);

      expect(result).toEqual(mockWallet);
      expect(manager.findOne).toHaveBeenCalledWith(EmployeeWallet, {
        where: { userId: mockUserId, tenantId: mockTenantId },
        lock: { mode: 'pessimistic_write' },
      });
      expect(manager.create).not.toHaveBeenCalled();
      expect(manager.save).not.toHaveBeenCalled();
    });

    it('should create wallet when missing (manager)', async () => {
      const createdWallet = createMockEmployeeWallet({
        userId: mockUserId,
        tenantId: mockTenantId,
        pendingBalance: 0,
        payableBalance: 0,
      }) as unknown as EmployeeWallet;

      const manager = createTxManager({
        findOne: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockReturnValue(createdWallet),
        save: jest.fn().mockResolvedValue(createdWallet),
      });

      const result = await service.getOrCreateWalletWithManager(manager, mockUserId);

      expect(result).toEqual(createdWallet);
      expect(manager.create).toHaveBeenCalledWith(EmployeeWallet, {
        userId: mockUserId,
        pendingBalance: 0,
        payableBalance: 0,
        tenantId: mockTenantId,
      });
      expect(manager.save).toHaveBeenCalledWith(createdWallet);
    });

    it('should handle concurrent wallet creation (unique_violation) by reloading wallet', async () => {
      const existingWallet = createMockEmployeeWallet({
        userId: mockUserId,
        tenantId: mockTenantId,
        pendingBalance: 0,
        payableBalance: 0,
      }) as unknown as EmployeeWallet;

      const manager = createTxManager({
        findOne: jest.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(existingWallet),
        create: jest.fn().mockReturnValue(existingWallet),
        save: jest.fn().mockRejectedValue({ code: '23505' }),
      });

      const result = await service.getOrCreateWalletWithManager(manager, mockUserId);

      expect(result).toEqual(existingWallet);
      expect(manager.save).toHaveBeenCalled();
      expect(manager.findOne).toHaveBeenCalledTimes(2);
    });
  });

  describe('getAllWalletsCursor', () => {
    it('should delegate to CursorPaginationHelper.paginate', async () => {
      const query = new CursorPaginationDto();
      query.cursor = 'cursor-123';
      query.limit = 10;

      const paginateSpy = jest
        .spyOn(CursorPaginationHelper, 'paginate')
        .mockResolvedValue({ data: [mockWallet], nextCursor: 'next-cursor' });

      const result = await service.getAllWalletsCursor(query);

      expect(result).toEqual({ data: [mockWallet], nextCursor: 'next-cursor' });
      expect(mockWalletRepository.createQueryBuilder).toHaveBeenCalledWith('wallet');
      expect(paginateSpy).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          cursor: 'cursor-123',
          limit: 10,
          alias: 'wallet',
        }),
      );
    });
  });

  describe('addPendingCommission', () => {
    it('should reject non-positive amounts', async () => {
      const manager = createTxManager();

      await expect(service.addPendingCommission(manager, mockUserId, 0)).rejects.toThrow(BadRequestException);
    });

    it('should create wallet if missing and add pending balance', async () => {
      const manager = createTxManager({
        findOne: jest.fn().mockResolvedValue(null),
      });

      const result = await service.addPendingCommission(manager, mockUserId, 25);

      expect(result.pendingBalance).toBe(25);
      expect(result.payableBalance).toBe(0);
      expect(result.tenantId).toBe(mockTenantId);
      expect(manager.save).toHaveBeenCalled();
      expect(DomainEventsCollector.peekCount(manager)).toBe(1);
      expect(mockEventBus.publish).not.toHaveBeenCalled();
    });

    it('should add to pending balance when wallet exists', async () => {
      const existing = createMockEmployeeWallet({
        userId: mockUserId,
        tenantId: mockTenantId,
        pendingBalance: 10,
        payableBalance: 0,
      }) as unknown as EmployeeWallet;

      const manager = createTxManager({
        findOne: jest.fn().mockResolvedValue(existing),
      });

      const result = await service.addPendingCommission(manager, mockUserId, 5);

      expect(result.pendingBalance).toBe(15);
      expect(manager.save).toHaveBeenCalledWith(existing);
    });

    it('collects WalletBalanceUpdatedEvent without publishing until drained', async () => {
      const existing = createMockEmployeeWallet({
        userId: mockUserId,
        tenantId: mockTenantId,
        pendingBalance: 10,
        payableBalance: 0,
      }) as unknown as EmployeeWallet;

      const manager = createTxManager({
        findOne: jest.fn().mockResolvedValue(existing),
      });

      await service.addPendingCommission(manager, mockUserId, 5);
      expect(mockEventBus.publish).not.toHaveBeenCalled();

      service.publishDrainedEvents(manager);

      expect(mockEventBus.publish).toHaveBeenCalledTimes(1);
      expect(mockEventBus.publish.mock.calls[0][0]).toBeInstanceOf(WalletBalanceUpdatedEvent);
      expect(DomainEventsCollector.peekCount(manager)).toBe(0);
    });
  });

  describe('subtractPendingCommission', () => {
    it('should reject non-positive amounts', async () => {
      const manager = createTxManager();

      await expect(service.subtractPendingCommission(manager, mockUserId, 0)).rejects.toThrow(BadRequestException);
    });

    it('should subtract from pending balance', async () => {
      const existing = createMockEmployeeWallet({
        userId: mockUserId,
        tenantId: mockTenantId,
        pendingBalance: 10,
        payableBalance: 0,
      }) as unknown as EmployeeWallet;

      const manager = createTxManager({
        findOne: jest.fn().mockResolvedValue(existing),
      });

      const result = await service.subtractPendingCommission(manager, mockUserId, 4);
      expect(result.pendingBalance).toBe(6);
    });

    it('should throw BadRequestException when subtraction exceeds pending balance', async () => {
      const existing = createMockEmployeeWallet({
        userId: mockUserId,
        tenantId: mockTenantId,
        pendingBalance: 3,
        payableBalance: 0,
      }) as unknown as EmployeeWallet;

      const manager = createTxManager({
        findOne: jest.fn().mockResolvedValue(existing),
      });

      await expect(service.subtractPendingCommission(manager, mockUserId, 10)).rejects.toThrow(BadRequestException);
    });

    it('should throw NotFoundException when wallet missing', async () => {
      const manager = createTxManager({
        findOne: jest.fn().mockResolvedValue(null),
      });

      await expect(service.subtractPendingCommission(manager, mockUserId, 5)).rejects.toThrow(NotFoundException);
    });
  });

  describe('moveToPayable', () => {
    it('should reject non-positive amounts', async () => {
      const manager = createTxManager();

      await expect(service.moveToPayable(manager, mockUserId, 0)).rejects.toThrow(BadRequestException);
    });

    it('should reject if transfer exceeds pending balance', async () => {
      const existing = createMockEmployeeWallet({
        userId: mockUserId,
        tenantId: mockTenantId,
        pendingBalance: 5,
        payableBalance: 0,
      }) as unknown as EmployeeWallet;

      const manager = createTxManager({
        findOne: jest.fn().mockResolvedValue(existing),
      });

      await expect(service.moveToPayable(manager, mockUserId, 10)).rejects.toThrow(BadRequestException);
    });

    it('should move pending balance to payable', async () => {
      const existing = createMockEmployeeWallet({
        userId: mockUserId,
        tenantId: mockTenantId,
        pendingBalance: 10,
        payableBalance: 2,
      }) as unknown as EmployeeWallet;

      const manager = createTxManager({
        findOne: jest.fn().mockResolvedValue(existing),
      });

      const result = await service.moveToPayable(manager, mockUserId, 4);
      expect(result.pendingBalance).toBe(6);
      expect(result.payableBalance).toBe(6);
    });
  });

  describe('resetPayableBalance', () => {
    it('should set payable balance to 0', async () => {
      const existing = createMockEmployeeWallet({
        userId: mockUserId,
        tenantId: mockTenantId,
        pendingBalance: 0,
        payableBalance: 123,
      }) as unknown as EmployeeWallet;

      const manager = createTxManager({
        findOne: jest.fn().mockResolvedValue(existing),
      });

      const result = await service.resetPayableBalance(manager, mockUserId);
      expect(result.payableBalance).toBe(0);
    });
  });

  describe('refundPayableBalance', () => {
    it('should return wallet without changes when refund amount is 0', async () => {
      const manager = createTxManager({
        findOne: jest.fn().mockResolvedValue(mockWallet),
      });

      const spy = jest.spyOn(service, 'getOrCreateWalletWithManager');

      const result = await service.refundPayableBalance(manager, mockUserId, 0);

      expect(result).toEqual(mockWallet);
      expect(spy).toHaveBeenCalledWith(manager, mockUserId);
    });

    it('should add to payable balance and log', async () => {
      const existing = createMockEmployeeWallet({
        userId: mockUserId,
        tenantId: mockTenantId,
        payableBalance: 5,
      }) as unknown as EmployeeWallet;

      const manager = createTxManager({
        findOne: jest.fn().mockResolvedValue(existing),
      });

      const loggerSpy = jest.spyOn((service as unknown as { logger: Logger }).logger, 'log');

      const result = await service.refundPayableBalance(manager, mockUserId, 2);

      expect(result.payableBalance).toBe(7);
      expect(loggerSpy).toHaveBeenCalled();
    });
  });

  describe('batchPendingCommissionUpdates', () => {
    it('locks and updates wallets in deterministic userId order', async () => {
      const walletA = createMockEmployeeWallet({
        userId: 'a',
        tenantId: mockTenantId,
        pendingBalance: 0,
      }) as unknown as EmployeeWallet;
      const walletB = createMockEmployeeWallet({
        userId: 'b',
        tenantId: mockTenantId,
        pendingBalance: 100,
      }) as unknown as EmployeeWallet;

      const findOne = jest.fn().mockResolvedValueOnce(walletA).mockResolvedValueOnce(walletB);
      const manager = createTxManager({
        findOne,
        save: jest.fn().mockImplementation((_entity, wallets) => Promise.resolve(wallets)),
      });

      await service.batchPendingCommissionUpdates(manager, [
        { userId: 'b', action: 'subtract', amount: 40 },
        { userId: 'a', action: 'add', amount: 40 },
      ]);

      expect(findOne.mock.calls[0][1].where.userId).toBe('a');
      expect(findOne.mock.calls[1][1].where.userId).toBe('b');
      expect(walletA.pendingBalance).toBe(40);
      expect(walletB.pendingBalance).toBe(60);
      expect(DomainEventsCollector.peekCount(manager)).toBe(2);
    });
  });

  describe('publish-after-commit rollback semantics', () => {
    it('discards collected events when drain is skipped (simulates rollback)', async () => {
      const existing = createMockEmployeeWallet({
        userId: mockUserId,
        tenantId: mockTenantId,
        pendingBalance: 10,
      }) as unknown as EmployeeWallet;

      const manager = createTxManager({
        findOne: jest.fn().mockResolvedValue(existing),
      });

      await service.addPendingCommission(manager, mockUserId, 5);
      // Simulate TenantScopedManager catch path: drain without publish.
      DomainEventsCollector.drain(manager);

      expect(mockEventBus.publish).not.toHaveBeenCalled();
      expect(DomainEventsCollector.peekCount(manager)).toBe(0);
    });
  });
});
