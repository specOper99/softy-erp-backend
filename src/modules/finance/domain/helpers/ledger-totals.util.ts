import { MathUtils } from '../../../../common/utils/math.utils';
import { TransactionType } from '../enums/transaction-type.enum';

/**
 * The one rule for reading totals off the ledger, shared by the finance summary, P&L, statements,
 * dashboards and package reports:
 *
 * - every row counts in the tenant's base currency (`amount * exchange_rate`)
 * - a REFUND is reduced income, not an expense: income = INCOME - REFUND
 * - net = income - expenses - payroll
 *
 * A void adds a negative row of the same type, so an original and its reversal cancel out.
 * The SQL expects the transactions table under the alias `t`.
 */
export const LEDGER_BASE_AMOUNT_SQL = '(t.amount * COALESCE(t.exchange_rate, 1))';

export const LEDGER_SUM_SQL = {
  income: `COALESCE(SUM(CASE t.type WHEN 'INCOME' THEN ${LEDGER_BASE_AMOUNT_SQL} WHEN 'REFUND' THEN -${LEDGER_BASE_AMOUNT_SQL} ELSE 0 END), 0)`,
  refunds: `COALESCE(SUM(CASE WHEN t.type = 'REFUND' THEN ${LEDGER_BASE_AMOUNT_SQL} ELSE 0 END), 0)`,
  expenses: `COALESCE(SUM(CASE WHEN t.type = 'EXPENSE' THEN ${LEDGER_BASE_AMOUNT_SQL} ELSE 0 END), 0)`,
  payroll: `COALESCE(SUM(CASE WHEN t.type = 'PAYROLL' THEN ${LEDGER_BASE_AMOUNT_SQL} ELSE 0 END), 0)`,
} as const;

export interface LedgerTotals {
  /** After refunds. */
  income: number;
  /** Already taken off `income`; for display only. */
  refunds: number;
  expenses: number;
  payroll: number;
  net: number;
}

export type LedgerSumsRaw = Record<keyof typeof LEDGER_SUM_SQL, string | number | null>;

/** Totals from a row selected with `LEDGER_SUM_SQL`. */
export function ledgerTotalsFromSums(row: Partial<LedgerSumsRaw> | undefined): LedgerTotals {
  const income = MathUtils.parseFinancialAmount(row?.income);
  const expenses = MathUtils.parseFinancialAmount(row?.expenses);
  const payroll = MathUtils.parseFinancialAmount(row?.payroll);
  return {
    income,
    refunds: MathUtils.parseFinancialAmount(row?.refunds),
    expenses,
    payroll,
    net: MathUtils.subtract(MathUtils.subtract(income, expenses), payroll),
  };
}

/** Totals from individual rows whose amounts are already in the base currency. */
export function ledgerTotalsFromRows(rows: Array<{ type: string; amount: number }>): LedgerTotals {
  const sum = (type: TransactionType) =>
    rows.reduce((total, row) => (row.type === type ? MathUtils.add(total, row.amount) : total), 0);
  const refunds = sum(TransactionType.REFUND);
  return ledgerTotalsFromSums({
    income: MathUtils.subtract(sum(TransactionType.INCOME), refunds),
    refunds,
    expenses: sum(TransactionType.EXPENSE),
    payroll: sum(TransactionType.PAYROLL),
  });
}
