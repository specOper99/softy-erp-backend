import type { TestingModule } from '@nestjs/testing';
import { Test } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import type { Response } from 'express';
import { CacheUtilsService } from '../../../common/cache/cache-utils.service';
import { DashboardController } from './dashboard.controller';
import { DashboardService } from '../application/dashboard.service';
import { ReportGeneratorService } from '../application/report-generator.service';
import { ExportFormat, ReportPeriod } from './dto/dashboard.dto';

describe('DashboardController', () => {
  let controller: DashboardController;
  let service: DashboardService;
  let reportGenerator: ReportGeneratorService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      controllers: [DashboardController],
      providers: [
        {
          provide: DashboardService,
          useValue: {
            getRevenueSummary: jest.fn().mockResolvedValue([]),
            getStaffPerformance: jest.fn().mockResolvedValue([]),
            getPackageStats: jest.fn().mockResolvedValue([]),
            getKpiSummary: jest.fn().mockResolvedValue({}),
            getBookingTrends: jest.fn().mockResolvedValue([]),
            getRevenueStats: jest.fn().mockResolvedValue({}),
            getReportDates: jest.fn().mockResolvedValue({ startDate: '2026-01-01', endDate: '2026-01-31' }),
          },
        },
        {
          provide: ReportGeneratorService,
          useValue: {
            generateDashboardPdf: jest.fn().mockResolvedValue(new Uint8Array()),
          },
        },
        {
          provide: CacheUtilsService,
          useValue: {
            get: jest.fn(),
            set: jest.fn(),
          },
        },
        {
          provide: ConfigService,
          useValue: { get: jest.fn().mockReturnValue(undefined) },
        },
      ],
    }).compile();

    controller = module.get<DashboardController>(DashboardController);
    service = module.get<DashboardService>(DashboardService);
    reportGenerator = module.get(ReportGeneratorService);
  });

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });

  it('exports a PDF for the dates of the chosen period', async () => {
    const res = { setHeader: jest.fn(), send: jest.fn() } as unknown as Response;
    await controller.exportData({ format: ExportFormat.PDF, period: ReportPeriod.MONTH }, res);

    expect(reportGenerator.generateDashboardPdf).toHaveBeenCalledWith(expect.any(Object), {
      startDate: '2026-01-01',
      endDate: '2026-01-31',
    });
    expect(res.setHeader).toHaveBeenCalledWith('Content-Type', 'application/pdf');
  });

  describe('getSummary', () => {
    it('should call service.getRevenueSummary', async () => {
      await controller.getSummary({});
      expect(service.getRevenueSummary).toHaveBeenCalled();
    });

    it('should propagate errors', async () => {
      service.getRevenueSummary = jest.fn().mockRejectedValue(new Error('Summary Error'));
      await expect(controller.getSummary({})).rejects.toThrow('Summary Error');
    });
  });

  describe('getStaffPerformance', () => {
    it('should call service.getStaffPerformance', async () => {
      await controller.getStaffPerformance({});
      expect(service.getStaffPerformance).toHaveBeenCalled();
    });

    it('should propagate errors', async () => {
      service.getStaffPerformance = jest.fn().mockRejectedValue(new Error('Perf Error'));
      await expect(controller.getStaffPerformance({})).rejects.toThrow('Perf Error');
    });
  });

  describe('getPackageStats', () => {
    it('should call service.getPackageStats', async () => {
      await controller.getPackageStats({});
      expect(service.getPackageStats).toHaveBeenCalled();
    });

    it('should propagate errors', async () => {
      service.getPackageStats = jest.fn().mockRejectedValue(new Error('Pkg Error'));
      await expect(controller.getPackageStats({})).rejects.toThrow('Pkg Error');
    });
  });
});
