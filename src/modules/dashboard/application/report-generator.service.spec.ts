import { PDFDocument } from 'pdf-lib';
import { mockTenantContext } from '../../../../test/helpers/mock-factories';
import { readPdfText } from '../../../../test/helpers/pdf-reader';
import { createRealI18n, mockRequestLanguage } from '../../../../test/helpers/real-i18n';
import type { I18nService } from '../../../common/i18n';
import type { TenantsService } from '../../tenants/application/tenants.service';
import { ReportGeneratorService } from './report-generator.service';

const DATES = { startDate: '2026-01-01', endDate: '2026-03-31T21:30:00.000Z' };

describe('ReportGeneratorService', () => {
  let i18n: I18nService;
  let baseCurrency: string;
  let service: ReportGeneratorService;

  beforeAll(async () => {
    i18n = await createRealI18n();
  });

  beforeEach(() => {
    baseCurrency = 'IQD';
    const tenants = {
      findOne: jest.fn(async () => ({ name: 'ستوديو زينب', timezone: 'Asia/Baghdad', baseCurrency })),
    };
    service = new ReportGeneratorService(tenants as unknown as TenantsService, i18n);
    mockTenantContext('tenant-123');
    mockRequestLanguage('en');
  });
  afterEach(() => jest.restoreAllMocks());

  /** The text of the PDF, with plain spaces and without the invisible direction marks around amounts. */
  const textOf = async (pdf: Promise<Uint8Array>) =>
    (await readPdfText(await pdf)).map((line) => line.replace(/[\u200E\u200F]/g, '').replace(/\s/g, ' '));

  const dashboardData = (
    staffNames: string[],
    revenueByMonth = [{ month: '2026-01', revenue: 900, payouts: 100, net: 800 }],
  ) => ({
    kpis: {
      totalRevenue: 1500000,
      totalBookings: 10,
      taskCompletionRate: 85,
      averageBookingValue: 150000,
      activeStaffCount: 2,
    },
    revenue: {
      totalRevenue: 1500000,
      totalRefunds: 0,
      totalExpenses: 0,
      totalPayroll: 0,
      netProfit: 1500000,
      revenueByMonth,
    },
    bookingTrends: [],
    staffPerformance: staffNames.map((staffName) => ({ staffName, completedTasks: 3, totalCommission: 0 })),
    packageStats: [],
  });

  describe('generateRevenueByPackagePdf', () => {
    it('starts with the studio, the period in its timezone and the currency', async () => {
      const lines = await textOf(service.generateRevenueByPackagePdf([], DATES));
      expect(lines).toEqual([
        'ستوديو زينب',
        'Revenue by Package',
        'Period',
        '2026-01-01 – 2026-04-01',
        'Currency',
        'IQD',
        'Package',
        'Bookings',
        'Total revenue',
        'No data for this period',
      ]);
    });

    it('prints Arabic, Kurdish, mixed and unprintable package names', async () => {
      const names = ['باقة الزفاف Premium 2026 (VIP)', 'پاکێجی گوڵ و ڤیدیۆ', 'Gold', 'Party 🎉'];
      const rows = names.map((packageName) => ({ packageName, bookingCount: 2, totalRevenue: 1500000 }));
      const lines = await textOf(service.generateRevenueByPackagePdf(rows, DATES));
      expect(lines).toEqual(expect.arrayContaining([...names.slice(0, 3), 'Party \uFFFD', 'IQD 1,500,000']));
    });

    it('prints all of 200 rows over several pages', async () => {
      const rows = Array.from({ length: 200 }, (_, i) => ({
        packageName: `باقة ${i + 1}`,
        bookingCount: 1,
        totalRevenue: 10.5,
      }));
      baseCurrency = 'USD';
      const bytes = await service.generateRevenueByPackagePdf(rows, DATES);
      const lines = await textOf(Promise.resolve(bytes));
      expect((await PDFDocument.load(bytes)).getPageCount()).toBeGreaterThan(3);
      expect(lines.filter((line) => line.startsWith('باقة'))).toEqual(rows.map((row) => row.packageName));
      expect(lines.filter((line) => line === '$10.50')).toHaveLength(200);
    });
  });

  it('generatePnLPdf prints each month in the studio currency', async () => {
    const rows = [{ period: '2026-01', income: 1000, expenses: 1500, payroll: 200, net: -700 }];
    const lines = await textOf(service.generatePnLPdf(rows, DATES));
    expect(lines.slice(-5)).toEqual(['2026-01', 'IQD 1,000', 'IQD 1,500', 'IQD 200', '-IQD 700']);
  });

  it.each([
    ['en', 'Dashboard Report', 'Completed tasks'],
    ['ar', 'تقرير لوحة التحكم', 'المهام المكتملة'],
    ['ku', 'ڕاپۆرتی داشبۆرد', 'ئەرکە تەواوکراوەکان'],
    ['fr', 'Rapport du tableau de bord', 'Tâches terminées'],
  ])('generateDashboardPdf follows the language of the request (%s)', async (language, ...labels) => {
    mockRequestLanguage(language);
    const lines = await textOf(service.generateDashboardPdf(dashboardData(['زينب عبد الله', 'ئاڤان ڕەسوڵ']), DATES));
    expect(lines).toEqual(expect.arrayContaining([...labels, 'زينب عبد الله', 'ئاڤان ڕەسوڵ', '85.0%', '2026-01']));
    expect(lines.filter((line) => line.startsWith('pdf.'))).toEqual([]);
  });

  it('generateDashboardPdf works for a studio without any data', async () => {
    const lines = await textOf(service.generateDashboardPdf(dashboardData([], []), DATES));
    expect(lines.filter((line) => line === 'No data for this period')).toHaveLength(2);
  });
});
