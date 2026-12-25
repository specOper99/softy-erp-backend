export interface PnLReportRow {
  period: string;
  income: number;
  expenses: number;
  payroll: number;
  net: number;
}

export interface RevenueByPackageRow {
  packageName: string;
  bookingCount: number;
  totalRevenue: number;
}

/** First and last day of a report, as calendar dates or ISO timestamps. */
export interface ReportDates {
  startDate: string;
  endDate: string;
}
