import { NotFoundException } from '@nestjs/common';
import type { TestingModule } from '@nestjs/testing';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import type { MockRepository } from '../../../../test/helpers/mock-factories';
import {
  createMockRecurringTransaction,
  createMockRepository,
  mockTenantContext,
} from '../../../../test/helpers/mock-factories';
import type { CombinedPaginationDto } from '../../../common/dto/combined-pagination.dto';
import { DistributedLockService } from '../../../common/services/distributed-lock.service';
import { TenantContextService } from '../../../common/services/tenant-context.service';
import { TenantsService } from '../../tenants/application/tenants.service';
import type {
  CreateRecurringTransactionDto,
  UpdateRecurringTransactionDto,
} from '../api/dto/recurring-transaction.dto';
import {
  RecurringFrequency,
  RecurringStatus,
  RecurringTransaction,
} from '../domain/entities/recurring-transaction.entity';
import type { Transaction } from '../domain/entities/transaction.entity';
import { TransactionType } from '../domain/enums/transaction-type.enum';
import { RecurringTransactionRepository } from '../infrastructure/recurring-transaction.repository';
import { FinanceService } from './finance.service';
import { RecurringTransactionService } from './recurring-transaction.service';

describe('RecurringTransactionService', () => {
  let service: RecurringTransactionService;
  let recurringRepo: MockRepository<RecurringTransaction>;
  let financeService: jest.Mocked<FinanceService>;
  let rawRecurringQueryBuilder: {
    where: jest.Mock;
    andWhere: jest.Mock;
    orderBy: jest.Mock;
    take: jest.Mock;
    getMany: jest.Mock;
  };
  let manager: { findOne: jest.Mock; exists: jest.Mock; update: jest.Mock };

  const mockTenantId = 'tenant-123';
  const mockRecurringTransaction = createMockRecurringTransaction({
    id: 'rt-123',
    tenantId: mockTenantId,
    name: 'Monthly Rent',
    type: TransactionType.EXPENSE,
    amount: 5000,
    currency: 'USD',
    frequency: RecurringFrequency.MONTHLY,
    status: RecurringStatus.ACTIVE,
    runCount: 0,
  }) as unknown as RecurringTransaction;

  beforeEach(async () => {
    manager = { findOne: jest.fn(), exists: jest.fn().mockResolvedValue(false), update: jest.fn() };
    rawRecurringQueryBuilder = {
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      take: jest.fn().mockReturnThis(),
      getMany: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        RecurringTransactionService,
        {
          provide: RecurringTransactionRepository,
          useValue: createMockRepository(),
        },
        {
          provide: FinanceService,
          useValue: {
            createTransactionWithManager: jest.fn(),
            notifyTransactionCreated: jest.fn().mockResolvedValue(undefined),
          },
        },
        {
          provide: DataSource,
          useValue: {
            createQueryBuilder: jest.fn().mockReturnValue(rawRecurringQueryBuilder),
            transaction: (work: (m: typeof manager) => Promise<unknown>) => work(manager),
          },
        },
        {
          provide: DistributedLockService,
          useValue: {
            withLock: jest.fn().mockImplementation(async (_key: string, callback: () => Promise<unknown>) => {
              return callback();
            }),
          },
        },
        {
          provide: TenantsService,
          useValue: { findOne: jest.fn().mockResolvedValue({ timezone: 'UTC' }) },
        },
      ],
    }).compile();

    service = module.get<RecurringTransactionService>(RecurringTransactionService);
    recurringRepo = module.get(RecurringTransactionRepository);
    financeService = module.get(FinanceService);

    mockTenantContext(mockTenantId);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('create', () => {
    it('should create recurring transaction', async () => {
      const dto = {
        name: 'Monthly Rent',
        type: TransactionType.EXPENSE,
        amount: 5000,
        startDate: '2024-01-01',
        frequency: RecurringFrequency.MONTHLY,
      } as CreateRecurringTransactionDto;
      recurringRepo.create.mockReturnValue(mockRecurringTransaction);
      recurringRepo.save.mockResolvedValue(mockRecurringTransaction);

      const result = await service.create(dto);

      expect(recurringRepo.create).toHaveBeenCalledWith({
        ...dto,
        endDate: null,
        nextRunDate: '2024-01-01',
        status: RecurringStatus.ACTIVE,
        rruleString: expect.stringContaining('FREQ=MONTHLY'),
      });
      expect(result).toEqual(mockRecurringTransaction);
    });
  });

  describe('findAll', () => {
    it('should return all recurring transactions for tenant', async () => {
      recurringRepo.find.mockResolvedValue([mockRecurringTransaction]);

      const mockCombinedPaginationDto = {
        getSkip: () => 0,
        getTake: () => 20,
      } as unknown as CombinedPaginationDto;

      const result = await service.findAll(mockCombinedPaginationDto);

      expect(recurringRepo.find).toHaveBeenCalledWith({
        skip: 0,
        take: 20,
      });
      expect(result).toHaveLength(1);
    });
  });

  describe('findOne', () => {
    it('should return recurring transaction by id', async () => {
      recurringRepo.findOne.mockResolvedValue(mockRecurringTransaction);

      const result = await service.findOne('rt-123');

      expect(recurringRepo.findOne).toHaveBeenCalledWith({
        where: { id: 'rt-123' },
      });
      expect(result).toEqual(mockRecurringTransaction);
    });

    it('should throw NotFoundException when not found', async () => {
      recurringRepo.findOne.mockResolvedValue(null);

      await expect(service.findOne('non-existent')).rejects.toThrow(NotFoundException);
    });
  });

  describe('update', () => {
    it('should update recurring transaction', async () => {
      const dto = { amount: 6000 } as UpdateRecurringTransactionDto;
      recurringRepo.findOne.mockResolvedValue({
        ...mockRecurringTransaction,
      } as unknown as RecurringTransaction);
      recurringRepo.save.mockResolvedValue({
        ...mockRecurringTransaction,
        amount: 6000,
      } as unknown as RecurringTransaction);

      const result = await service.update('rt-123', dto);

      expect(result.amount).toBe(6000);
    });
  });

  describe('remove', () => {
    it('should remove recurring transaction', async () => {
      recurringRepo.findOne.mockResolvedValue(mockRecurringTransaction);
      recurringRepo.remove.mockResolvedValue(mockRecurringTransaction);

      await service.remove('rt-123');

      expect(recurringRepo.remove).toHaveBeenCalledWith(mockRecurringTransaction);
    });

    it('should throw NotFoundException when not found', async () => {
      recurringRepo.findOne.mockResolvedValue(null);

      await expect(service.remove('non-existent')).rejects.toThrow(NotFoundException);
    });
  });

  // The posting itself (dates, limits, idempotency, rollback) is covered on a real database in
  // test/integration/workflows/recurring-transactions.integration.spec.ts.
  describe('processDueTransactions', () => {
    const due = { ...mockRecurringTransaction, nextRunDate: '2024-01-31', startDate: '2024-01-31', interval: 1 };

    beforeEach(() => {
      rawRecurringQueryBuilder.getMany.mockResolvedValue([due]);
      manager.findOne.mockResolvedValue({ ...due, maxOccurrences: 1 });
      financeService.createTransactionWithManager.mockResolvedValue({ id: 'tx-1' } as Transaction);
    });

    it('posts a due rule and moves it on in the same transaction', async () => {
      const logSpy = jest.spyOn(service['logger'], 'log');

      await service.processDueTransactions();

      expect(financeService.createTransactionWithManager).toHaveBeenCalledWith(
        manager,
        expect.objectContaining({ amount: 5000, idempotencyKey: 'recurring:rt-123:2024-01-31' }),
      );
      expect(manager.update).toHaveBeenCalledWith(
        RecurringTransaction,
        { id: 'rt-123', tenantId: mockTenantId },
        expect.objectContaining({ runCount: 1, nextRunDate: '2024-02-29', status: RecurringStatus.COMPLETED }),
      );
      expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('1 succeeded, 0 failed'));
    });

    it('does not count a failed notification as a failed run', async () => {
      financeService.notifyTransactionCreated.mockRejectedValue(new Error('cache down'));
      const logSpy = jest.spyOn(service['logger'], 'log');

      await service.processDueTransactions();

      expect(recurringRepo.update).not.toHaveBeenCalled();
      expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('1 succeeded, 0 failed'));
    });

    it.each([
      [0, RecurringStatus.ACTIVE],
      [2, RecurringStatus.FAILED],
    ])('records a failure after %i earlier ones as %s', async (failureCount, status) => {
      rawRecurringQueryBuilder.getMany.mockResolvedValue([{ ...due, failureCount }]);
      financeService.createTransactionWithManager.mockRejectedValue(new Error('DB timeout'));
      const logSpy = jest.spyOn(service['logger'], 'log');

      await service.processDueTransactions();

      expect(recurringRepo.update).toHaveBeenCalledWith(
        { id: 'rt-123', status: RecurringStatus.ACTIVE },
        { failureCount: failureCount + 1, lastError: 'DB timeout', status },
      );
      expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('0 succeeded, 1 failed'));
    });

    it('uncaught inner rejection is still counted as failed in cron summary', async () => {
      // e.g. TenantContextService.run() throws before the inner try/catch is reached.
      (jest.spyOn(TenantContextService, 'run') as jest.SpyInstance).mockRejectedValue(
        new Error('context setup failed'),
      );
      const logSpy = jest.spyOn(service['logger'], 'log');

      await expect(service.processDueTransactions()).resolves.not.toThrow();

      expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('0 succeeded, 1 failed'));
    });
  });
});
