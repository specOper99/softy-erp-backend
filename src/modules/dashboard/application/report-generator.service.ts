import { Injectable } from '@nestjs/common';
import { I18nContext, I18nService } from '../../../common/i18n';
import { PDF_COLORS, PdfWriter, formatPdfMoney } from '../../../common/services/pdf/pdf-writer';
import { TenantContextService } from '../../../common/services/tenant-context.service';
import { reportCalendarDate, resolveTimeZone } from '../../finance/domain/helpers/calendar-date.util';
import { TenantsService } from '../../tenants/application/tenants.service';
import {
  BookingTrendDto,
  DashboardKpiDto,
  PackageStatsDto,
  RevenueStatsDto,
  StaffPerformanceDto,
} from '../api/dto/dashboard.dto';
import type { PnLReportRow, ReportDates, RevenueByPackageRow } from './report.types';

interface OpenReport {
  pdf: PdfWriter;
  label: (key: string) => string;
  money: (amount: number) => string;
}

@Injectable()
export class ReportGeneratorService {
  constructor(
    private readonly tenantsService: TenantsService,
    private readonly i18n: I18nService,
  ) {}

  async generateDashboardPdf(
    data: {
      kpis: DashboardKpiDto;
      revenue: RevenueStatsDto;
      bookingTrends: BookingTrendDto[];
      staffPerformance: StaffPerformanceDto[];
      packageStats: PackageStatsDto[];
    },
    dates: ReportDates,
  ): Promise<Uint8Array> {
    const { pdf, label, money } = await this.openReport('dashboard_report', dates);
    const heading = (key: string): void => {
      pdf.space(15);
      pdf.line({ text: label(key), size: 14, bold: true });
    };

    heading('key_metrics');
    pdf.details([
      [label('total_revenue'), money(data.kpis.totalRevenue)],
      [label('total_bookings'), data.kpis.totalBookings.toString()],
      [label('task_completion'), `${data.kpis.taskCompletionRate.toFixed(1)}%`],
      [label('average_booking_value'), money(data.kpis.averageBookingValue)],
    ]);

    heading('revenue_by_month');
    pdf.table(
      [
        { header: label('month'), width: 1 },
        { header: label('revenue'), width: 1, numeric: true },
        { header: label('net'), width: 1, numeric: true },
      ],
      data.revenue.revenueByMonth.map((row) => [row.month, money(row.revenue), money(row.net)]),
      label('no_data'),
    );

    heading('staff_performance');
    pdf.table(
      [
        { header: label('staff_member'), width: 2 },
        { header: label('completed_tasks'), width: 1, numeric: true },
      ],
      data.staffPerformance.slice(0, 5).map((row) => [row.staffName, row.completedTasks.toString()]),
      label('no_data'),
    );
    return pdf.save();
  }

  async generatePnLPdf(data: PnLReportRow[], dates: ReportDates): Promise<Uint8Array> {
    const { pdf, label, money } = await this.openReport('profit_and_loss', dates);
    pdf.table(
      [
        { header: label('month'), width: 1 },
        ...['income', 'expenses', 'payroll', 'net'].map((key) => ({ header: label(key), width: 2, numeric: true })),
      ],
      data.map((row) => [
        row.period,
        money(row.income),
        money(row.expenses),
        money(row.payroll),
        { text: money(row.net), bold: true, color: row.net >= 0 ? PDF_COLORS.good : PDF_COLORS.bad },
      ]),
      label('no_data'),
    );
    return pdf.save();
  }

  async generateRevenueByPackagePdf(data: RevenueByPackageRow[], dates: ReportDates): Promise<Uint8Array> {
    const { pdf, label, money } = await this.openReport('revenue_by_package', dates);
    pdf.table(
      [
        { header: label('package'), width: 4 },
        { header: label('bookings'), width: 1, numeric: true },
        { header: label('total_revenue'), width: 2, numeric: true },
      ],
      data.map((row) => [row.packageName, row.bookingCount.toString(), money(row.totalRevenue)]),
      label('no_data'),
    );
    return pdf.save();
  }

  /** Starts a report in the request's language, with the studio, the period and the currency at the top. */
  private async openReport(titleKey: string, dates: ReportDates): Promise<OpenReport> {
    const tenant = await this.tenantsService.findOne(TenantContextService.getTenantIdOrThrow());
    const timeZone = resolveTimeZone(tenant.timezone);
    const language = I18nContext.current()?.lang ?? 'en';
    const label = (key: string): string => this.i18n.translate(`pdf.${key}`, { lang: language });

    const pdf = await PdfWriter.create({ studioName: tenant.name, title: label(titleKey), language });
    const [from, to] = [dates.startDate, dates.endDate].map((date) => reportCalendarDate(date, timeZone));
    pdf.details([
      [label('period'), `${from} – ${to}`],
      [label('currency'), tenant.baseCurrency],
    ]);
    pdf.space(10);
    return { pdf, label, money: (amount) => formatPdfMoney(amount, tenant.baseCurrency, language) };
  }
}
