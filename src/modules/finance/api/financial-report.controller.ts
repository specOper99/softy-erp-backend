import { Controller, Get, Query, Res, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { Roles } from '../../../common/decorators/roles.decorator';
import { RolesGuard } from '../../../common/guards/roles.guard';
import { PdfUtils } from '../../../common/utils/pdf.utils';
import { AnalyticsService } from '../../analytics/application/analytics.service';
import { MfaRequired } from '../../auth/infrastructure/decorators/mfa-required.decorator';
import { JwtAuthGuard } from '../../auth/infrastructure/guards/jwt-auth.guard';
import { MfaRequiredGuard } from '../../auth/infrastructure/guards/mfa-required.guard';
import { ReportGeneratorService } from '../../dashboard/application/report-generator.service';
import { Role } from '../../users/domain/enums/role.enum';
import { FinancialReportFilterDto } from './dto/financial-report.dto';
import { ProfitabilityQueryDto } from './dto/profitability.dto';
import { ClientStatementQueryDto, EmployeeStatementQueryDto, VendorStatementQueryDto } from './dto/statement.dto';
import { FinancialReportService } from '../application/financial-report.service';

@ApiTags('Financial Reports')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, MfaRequiredGuard, RolesGuard)
@Roles(Role.ADMIN)
@MfaRequired()
@Controller('finance/reports')
export class FinancialReportController {
  constructor(
    private readonly financialReportService: FinancialReportService,
    private readonly reportGeneratorService: ReportGeneratorService,
    private readonly analyticsService: AnalyticsService,
  ) {}

  @Get('pnl')
  @Roles(Role.ADMIN)
  @ApiOperation({ summary: 'Get Profit & Loss Report (JSON)' })
  async getProfitAndLoss(@Query() filter: FinancialReportFilterDto) {
    return this.financialReportService.getProfitAndLoss(filter);
  }

  @Get('pnl/pdf')
  @Roles(Role.ADMIN)
  @ApiOperation({ summary: 'Get Profit & Loss Report (PDF)' })
  async getProfitAndLossPdf(@Query() filter: FinancialReportFilterDto, @Res() res: Response) {
    const data = await this.financialReportService.getProfitAndLoss(filter);
    const pdfBytes = await this.reportGeneratorService.generatePnLPdf(data, filter);

    PdfUtils.sendPdfResponse(res, pdfBytes, 'profit_and_loss.pdf');
  }

  @Get('revenue-by-package')
  @ApiOperation({ summary: 'Get Revenue by Package Report (JSON)' })
  async getRevenueByPackage(@Query() filter: FinancialReportFilterDto) {
    return this.analyticsService.getRevenueByPackage(filter);
  }

  @Get('revenue-by-package/pdf')
  @ApiOperation({ summary: 'Get Revenue by Package Report (PDF)' })
  async getRevenueByPackagePdf(@Query() filter: FinancialReportFilterDto, @Res() res: Response) {
    const data = await this.analyticsService.getRevenueByPackage(filter);
    const pdfBytes = await this.reportGeneratorService.generateRevenueByPackagePdf(data, filter);

    PdfUtils.sendPdfResponse(res, pdfBytes, 'revenue_by_package.pdf');
  }

  @Get('statement/client')
  @ApiOperation({ summary: 'Get Client Statement' })
  async getClientStatement(@Query() query: ClientStatementQueryDto) {
    return this.financialReportService.getClientStatement(query);
  }

  @Get('statement/vendor')
  @ApiOperation({ summary: 'Get Vendor Statement' })
  async getVendorStatement(@Query() query: VendorStatementQueryDto) {
    return this.financialReportService.getVendorStatement(query);
  }

  @Get('statement/employee')
  @ApiOperation({ summary: 'Get Employee Statement' })
  async getEmployeeStatement(@Query() query: EmployeeStatementQueryDto) {
    return this.financialReportService.getEmployeeStatement(query);
  }

  @Get('profitability/packages')
  @ApiOperation({ summary: 'Get Offer/Package Profitability Report' })
  async getPackageProfitability(@Query() query: ProfitabilityQueryDto) {
    return this.financialReportService.getPackageProfitability(query);
  }
}
