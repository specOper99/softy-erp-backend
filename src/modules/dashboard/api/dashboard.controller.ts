import { Body, Controller, Get, Put, Query, Res, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { ApiErrorResponses } from '../../../common/decorators';
import { CurrentUser } from '../../../common/decorators/current-user.decorator';
import { Roles } from '../../../common/decorators/roles.decorator';
import { RolesGuard } from '../../../common/guards/roles.guard';
import { JwtAuthGuard } from '../../auth/infrastructure/guards/jwt-auth.guard';
import { User } from '../../users/domain/entities/user.entity';
import { Role } from '../../users/domain/enums/role.enum';
import { DashboardService } from '../application/dashboard.service';
import {
  BookingTrendDto,
  DashboardKpiDto,
  ExportFormat,
  ExportQueryDto,
  PackageStatsDto,
  ReportPeriod,
  ReportQueryDto,
  RevenueStatsDto,
  RevenueSummaryDto,
  StaffPerformanceDto,
  StudioKpisDto,
} from './dto/dashboard.dto';
import { DashboardPreferencesResponseDto, UpdateDashboardPreferencesDto } from './dto/update-preferences.dto';
import { UserDashboardConfig } from '../domain/entities/user-preference.entity';

import { CSV_CONTENT_TYPE, toCsv } from '../../../common/utils/csv.util';
import { ReportGeneratorService } from '../application/report-generator.service';

@ApiTags('Dashboard')
@ApiBearerAuth()
@ApiErrorResponses('BAD_REQUEST', 'UNAUTHORIZED', 'FORBIDDEN', 'TOO_MANY_REQUESTS')
@Controller('dashboard')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(Role.ADMIN, Role.OPS_MANAGER)
export class DashboardController {
  constructor(
    private readonly dashboardService: DashboardService,
    private readonly reportGeneratorService: ReportGeneratorService,
  ) {}

  @Get('kpis')
  @ApiOperation({ summary: 'Get key performance indicators' })
  @ApiQuery({ name: 'period', enum: ReportPeriod, required: false })
  @ApiQuery({ name: 'startDate', required: false })
  @ApiQuery({ name: 'endDate', required: false })
  @ApiResponse({ status: 200, description: 'KPI summary returned', type: DashboardKpiDto })
  @ApiResponse({ status: 401, description: 'common.unauthorized_plain' })
  @ApiResponse({ status: 403, description: 'Forbidden' })
  async getKpis(@Query() query: ReportQueryDto): Promise<DashboardKpiDto> {
    return this.dashboardService.getKpiSummary(query);
  }

  @Get('studio-kpis')
  @ApiOperation({
    summary: 'Get aggregated studio KPIs',
    description: 'Returns all studio metrics in a single call: bookings, tasks, staff, revenue, and notifications',
  })
  @ApiResponse({ status: 200, description: 'Studio KPIs retrieved successfully', type: StudioKpisDto })
  @ApiResponse({ status: 401, description: 'common.unauthorized_plain' })
  @ApiResponse({ status: 403, description: 'Forbidden' })
  async getStudioKpis(): Promise<StudioKpisDto> {
    return this.dashboardService.getStudioKpis();
  }

  @Get('summary')
  @ApiOperation({ summary: 'Get monthly revenue vs payouts summary' })
  @ApiQuery({ name: 'period', enum: ReportPeriod, required: false })
  @ApiQuery({ name: 'startDate', required: false })
  @ApiQuery({ name: 'endDate', required: false })
  @ApiResponse({ status: 200, description: 'Revenue summary returned', type: [RevenueSummaryDto] })
  async getSummary(@Query() query: ReportQueryDto): Promise<RevenueSummaryDto[]> {
    return this.dashboardService.getRevenueSummary(query);
  }

  @Get('revenue')
  @ApiOperation({ summary: 'Get detailed revenue statistics' })
  @ApiQuery({ name: 'period', enum: ReportPeriod, required: false })
  @ApiQuery({ name: 'startDate', required: false })
  @ApiQuery({ name: 'endDate', required: false })
  @ApiResponse({ status: 200, description: 'Revenue stats returned', type: RevenueStatsDto })
  async getRevenue(@Query() query: ReportQueryDto): Promise<RevenueStatsDto> {
    return this.dashboardService.getRevenueStats(query);
  }

  @Get('booking-trends')
  @ApiOperation({ summary: 'Get booking trends over time' })
  @ApiQuery({ name: 'period', enum: ReportPeriod, required: false })
  @ApiQuery({ name: 'startDate', required: false })
  @ApiQuery({ name: 'endDate', required: false })
  @ApiResponse({ status: 200, description: 'Booking trends returned', type: [BookingTrendDto] })
  async getBookingTrends(@Query() query: ReportQueryDto): Promise<BookingTrendDto[]> {
    return this.dashboardService.getBookingTrends(query);
  }

  @Get('staff-performance')
  @ApiOperation({ summary: 'Get staff performance ranking' })
  @ApiQuery({ name: 'period', enum: ReportPeriod, required: false })
  @ApiQuery({ name: 'startDate', required: false })
  @ApiQuery({ name: 'endDate', required: false })
  @ApiResponse({ status: 200, description: 'Staff performance returned', type: [StaffPerformanceDto] })
  async getStaffPerformance(@Query() query: ReportQueryDto): Promise<StaffPerformanceDto[]> {
    return this.dashboardService.getStaffPerformance(query);
  }

  @Get('package-stats')
  @ApiOperation({ summary: 'Get service package popularity and revenue' })
  @ApiQuery({ name: 'period', enum: ReportPeriod, required: false })
  @ApiQuery({ name: 'startDate', required: false })
  @ApiQuery({ name: 'endDate', required: false })
  @ApiResponse({ status: 200, description: 'Package stats returned', type: [PackageStatsDto] })
  async getPackageStats(@Query() query: ReportQueryDto): Promise<PackageStatsDto[]> {
    return this.dashboardService.getPackageStats(query);
  }

  @Get('export')
  @ApiOperation({ summary: 'Export dashboard data as CSV or PDF' })
  @ApiQuery({ name: 'format', enum: ExportFormat, required: false })
  @ApiQuery({ name: 'period', enum: ReportPeriod, required: false })
  @ApiQuery({ name: 'startDate', required: false })
  @ApiQuery({ name: 'endDate', required: false })
  @ApiResponse({ status: 200, description: 'Dashboard report exported' })
  async exportData(@Query() query: ExportQueryDto, @Res() res: Response): Promise<void> {
    const [kpis, revenue, bookingTrends, staffPerformance, packageStats] = await Promise.all([
      this.dashboardService.getKpiSummary(query),
      this.dashboardService.getRevenueStats(query),
      this.dashboardService.getBookingTrends(query),
      this.dashboardService.getStaffPerformance(query),
      this.dashboardService.getPackageStats(query),
    ]);

    if (query.format === ExportFormat.PDF) {
      const pdfBytes = await this.reportGeneratorService.generateDashboardPdf(
        { kpis, revenue, bookingTrends, staffPerformance, packageStats },
        await this.dashboardService.getReportDates(query),
      );

      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="dashboard-report-${new Date().toISOString().split('T')[0]}.pdf"`,
      );
      res.send(Buffer.from(pdfBytes));
    } else {
      const csvContent = toCsv([
        ['KEY PERFORMANCE INDICATORS'],
        ['Metric', 'Value'],
        ['Total Revenue', kpis.totalRevenue],
        ['Total Bookings', kpis.totalBookings],
        ['Task Completion Rate', `${kpis.taskCompletionRate.toFixed(2)}%`],
        ['Average Booking Value', kpis.averageBookingValue.toFixed(2)],
        ['Active Staff Count', kpis.activeStaffCount],
        [''],
        ['REVENUE BY MONTH'],
        ['Month', 'Revenue', 'Payouts', 'Net'],
        ...revenue.revenueByMonth.map((r) => [r.month, r.revenue, r.payouts, r.net]),
        [''],
        ['BOOKING TRENDS'],
        ['Date', 'Total', 'Confirmed', 'Completed', 'Cancelled'],
        ...bookingTrends.map((b) => [
          b.date,
          b.totalBookings,
          b.confirmedBookings,
          b.completedBookings,
          b.cancelledBookings,
        ]),
        [''],
        ['STAFF PERFORMANCE'],
        ['Staff Name', 'Completed Tasks', 'Total Commission'],
        ...staffPerformance.map((s) => [s.staffName, s.completedTasks, s.totalCommission]),
        [''],
        ['PACKAGE STATISTICS'],
        ['Package Name', 'Booking Count', 'Total Revenue'],
        ...packageStats.map((p) => [p.packageName, p.bookingCount, p.totalRevenue]),
      ]);
      const filename = `dashboard-report-${new Date().toISOString().split('T')[0]}.csv`;

      res.setHeader('Content-Type', CSV_CONTENT_TYPE);
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      res.send(csvContent);
    }
  }

  @Get('preferences')
  @ApiOperation({ summary: 'Get user dashboard preferences' })
  @ApiResponse({ status: 200, description: 'Dashboard preferences returned', type: DashboardPreferencesResponseDto })
  async getPreferences(@CurrentUser() user: User): Promise<UserDashboardConfig> {
    return this.dashboardService.getUserPreferences(user.id);
  }

  @Put('preferences')
  @ApiOperation({ summary: 'Update user dashboard preferences' })
  @ApiResponse({ status: 200, description: 'Dashboard preferences updated' })
  async updatePreferences(
    @CurrentUser() user: User,
    @Body() dto: UpdateDashboardPreferencesDto,
  ): Promise<UserDashboardConfig> {
    return this.dashboardService.updateUserPreferences(user.id, dto);
  }
}
