import type { TestingModule } from '@nestjs/testing';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { CacheUtilsService } from '../../../common/cache/cache-utils.service';
import { BookingRepository } from '../../bookings/infrastructure/booking.repository';
import { TransactionRepository } from '../../finance/infrastructure/transaction.repository';
import { ProfileRepository } from '../../hr/infrastructure/profile.repository';
import { NotificationRepository } from '../../notifications/infrastructure/notification.repository';
import { TaskStatus } from '../../tasks/domain/enums/task-status.enum';
import { TaskRepository } from '../../tasks/infrastructure/task.repository';
import { TenantsService } from '../../tenants/application/tenants.service';
import { ReportPeriod } from '../api/dto/dashboard.dto';
import { DashboardService } from './dashboard.service';
import { UserPreference } from '../domain/entities/user-preference.entity';
import { UserPreferenceRepository } from '../infrastructure/user-preference.repository';

// Mock TenantContextService to avoid ReferenceError/Circular Dependency issues in tests
jest.mock('../../../common/services/tenant-context.service', () => ({
  TenantContextService: {
    getTenantId: jest.fn().mockReturnValue('tenant-123'),
    getTenantIdOrThrow: jest.fn().mockReturnValue('tenant-123'),
  },
}));

describe('DashboardService', () => {
  let service: DashboardService;
  let transactionRepo: TransactionRepository;
  let taskRepo: TaskRepository;
  let bookingRepo: BookingRepository;

  const mockQueryBuilder = {
    select: jest.fn().mockReturnThis(),
    addSelect: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    andWhere: jest.fn().mockReturnThis(),
    innerJoin: jest.fn().mockReturnThis(),
    leftJoin: jest.fn().mockReturnThis(),
    groupBy: jest.fn().mockReturnThis(),
    addGroupBy: jest.fn().mockReturnThis(),
    orderBy: jest.fn().mockReturnThis(),
    setParameter: jest.fn().mockReturnThis(),
    take: jest.fn().mockReturnThis(),
    getRawOne: jest.fn(),
    getRawMany: jest.fn(),
    count: jest.fn(),
  };

  const mockRepository = {
    createQueryBuilder: jest.fn(() => mockQueryBuilder),
    count: jest.fn(),
  };

  beforeEach(async () => {
    // jest.spyOn(TenantContextService, 'getTenantId').mockReturnValue('tenant-123'); // Removed as we are using jest.mock

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        DashboardService,
        {
          provide: TransactionRepository,
          useValue: mockRepository,
        },
        {
          provide: TaskRepository,
          useValue: mockRepository,
        },
        {
          provide: BookingRepository,
          useValue: mockRepository,
        },
        {
          provide: ProfileRepository,
          useValue: mockRepository,
        },
        {
          provide: UserPreferenceRepository,
          useValue: mockRepository,
        },
        {
          provide: getRepositoryToken(UserPreference),
          useValue: mockRepository,
        },
        {
          provide: CacheUtilsService,
          useValue: { get: jest.fn(), set: jest.fn() },
        },
        {
          provide: NotificationRepository,
          useValue: mockRepository,
        },
        {
          provide: TenantsService,
          useValue: { findOne: jest.fn().mockResolvedValue({ timezone: 'Asia/Baghdad' }) },
        },
      ],
    }).compile();

    service = module.get<DashboardService>(DashboardService);
    transactionRepo = module.get<TransactionRepository>(TransactionRepository);
    taskRepo = module.get<TaskRepository>(TaskRepository);
    bookingRepo = module.get<BookingRepository>(BookingRepository);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('getKpiSummary', () => {
    it('averages the price of confirmed bookings instead of dividing revenue by bookings', async () => {
      mockQueryBuilder.getRawOne
        .mockResolvedValueOnce({ income: '1000' }) // Ledger
        .mockResolvedValueOnce({ total: '3', averagePrice: '1250.505' }) // Bookings
        .mockResolvedValueOnce({ total: '20', completed: '10' }) // Tasks
        .mockResolvedValueOnce({ total: '6', active: '5', onLeave: '1' }); // Staff

      const result = await service.getKpiSummary();

      expect(transactionRepo.createQueryBuilder).toHaveBeenCalledWith('t');
      expect(bookingRepo.createQueryBuilder).toHaveBeenCalledWith('b');
      expect(result).toEqual({
        totalRevenue: 1000,
        totalBookings: 3,
        taskCompletionRate: 50,
        averageBookingValue: 1250.51,
        activeStaffCount: 5,
      });
    });

    it('returns zeros when the period has no data', async () => {
      mockQueryBuilder.getRawOne
        .mockResolvedValueOnce({ income: null })
        .mockResolvedValueOnce({ total: '0', averagePrice: null })
        .mockResolvedValueOnce({ total: '0', completed: null })
        .mockResolvedValueOnce({ total: '0', active: null, onLeave: null });

      await expect(service.getKpiSummary()).resolves.toEqual({
        totalRevenue: 0,
        totalBookings: 0,
        taskCompletionRate: 0,
        averageBookingValue: 0,
        activeStaffCount: 0,
      });
    });
  });

  describe('periods', () => {
    // Baghdad is UTC+3, so each day starts at 21:00 UTC the day before.
    it.each([
      [ReportPeriod.DAY, '2026-08-19T21:00:00.000Z'],
      [ReportPeriod.WEEK, '2026-08-13T21:00:00.000Z'],
      [ReportPeriod.MONTH, '2026-07-31T21:00:00.000Z'],
      [ReportPeriod.QUARTER, '2026-06-30T21:00:00.000Z'],
      [ReportPeriod.YEAR, '2025-12-31T21:00:00.000Z'],
    ])('%s runs from the start of the calendar period to the end of the day', async (period, start) => {
      mockQueryBuilder.getRawMany.mockResolvedValue([]);

      await service.getPackageStats({ period, endDate: '2026-08-20' });

      expect(mockQueryBuilder.andWhere).toHaveBeenCalledWith('b.createdAt >= :start AND b.createdAt < :end', {
        start: new Date(start),
        end: new Date('2026-08-20T21:00:00.000Z'),
      });
    });
  });

  describe('getStudioKpis', () => {
    it('counts active staff and staff on leave', async () => {
      mockQueryBuilder.getRawOne
        .mockResolvedValueOnce({ total: '4', todayBookings: '1' }) // Bookings
        .mockResolvedValueOnce({ total: '9', todayTasks: '2' }) // Tasks
        .mockResolvedValueOnce({ total: '6', active: '5', onLeave: '1' }) // Staff
        .mockResolvedValueOnce({ total: '1000', monthly: '400' }); // Revenue
      mockRepository.count.mockResolvedValueOnce(3); // Unread notifications

      await expect(service.getStudioKpis()).resolves.toMatchObject({
        todayBookings: 1,
        todayTasks: 2,
        totalStaff: 6,
        activeStaff: 5,
        onLeaveStaff: 1,
        monthlyRevenue: 400,
        unreadNotifications: 3,
      });
    });
  });

  describe('getRevenueSummary', () => {
    it('should return revenue stats', async () => {
      const mockStats = [
        { month: '2023-01', income: '1000', payroll: '200' },
        { month: '2023-02', income: '1500', payroll: '300' },
      ];
      mockQueryBuilder.getRawMany.mockResolvedValue(mockStats);

      const result = await service.getRevenueSummary();

      expect(transactionRepo.createQueryBuilder).toHaveBeenCalledWith('t');
      expect(mockQueryBuilder.setParameter).toHaveBeenCalledWith('timeZone', 'Asia/Baghdad');
      expect(result).toEqual([
        { month: '2023-01', revenue: 1000, payouts: 200, net: 800 },
        { month: '2023-02', revenue: 1500, payouts: 300, net: 1200 },
      ]);
    });
    it('should handle null values in revenue stats', async () => {
      const mockStats = [{ month: '2023-01', income: null, payroll: null }];
      mockQueryBuilder.getRawMany.mockResolvedValue(mockStats);

      const result = await service.getRevenueSummary();

      expect(result).toEqual([{ month: '2023-01', revenue: 0, payouts: 0, net: 0 }]);
    });
  });

  describe('getStaffPerformance', () => {
    it('should return staff performance stats', async () => {
      const mockStats = [
        {
          staffName: 'John Doe',
          completedTasks: '10',
          totalCommission: '500',
        },
      ];
      mockQueryBuilder.getRawMany.mockResolvedValue(mockStats);

      const result = await service.getStaffPerformance();

      expect(taskRepo.createQueryBuilder).toHaveBeenCalledWith('task');
      // Tenant check removed as it's handled by repo
      expect(mockQueryBuilder.andWhere).toHaveBeenCalledWith('task.status = :status', { status: TaskStatus.COMPLETED });
      expect(result).toEqual([{ staffName: 'John Doe', completedTasks: 10, totalCommission: 500 }]);
    });

    it('should handle null values in staff performance', async () => {
      const mockStats = [
        {
          staffName: null,
          completedTasks: null,
          totalCommission: null,
        },
      ];
      mockQueryBuilder.getRawMany.mockResolvedValue(mockStats);

      const result = await service.getStaffPerformance();

      expect(result).toEqual([{ staffName: 'Unknown Staff', completedTasks: 0, totalCommission: 0 }]);
    });
  });

  describe('getPackageStats', () => {
    it('should return package stats', async () => {
      const mockStats = [
        {
          packageName: 'Wedding Package',
          bookingCount: '5',
          totalRevenue: '5000',
        },
      ];
      mockQueryBuilder.getRawMany.mockResolvedValue(mockStats);

      const result = await service.getPackageStats();

      expect(bookingRepo.createQueryBuilder).toHaveBeenCalledWith('b');
      expect(result).toEqual([
        {
          packageName: 'Wedding Package',
          bookingCount: 5,
          totalRevenue: 5000,
        },
      ]);
    });

    it('should handle null values in package stats', async () => {
      const mockStats = [
        {
          packageName: 'Pkg',
          bookingCount: null,
          totalRevenue: null,
        },
      ];
      mockQueryBuilder.getRawMany.mockResolvedValue(mockStats);

      const result = await service.getPackageStats();

      expect(result).toEqual([
        {
          packageName: 'Pkg',
          bookingCount: 0,
          totalRevenue: 0,
        },
      ]);
    });
  });
});
