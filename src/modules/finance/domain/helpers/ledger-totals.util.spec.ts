import { ledgerTotalsFromRows, ledgerTotalsFromSums } from './ledger-totals.util';

describe('ledger-totals.util', () => {
  it('takes refunds off income and lets a void cancel its original', () => {
    expect(
      ledgerTotalsFromRows([
        { type: 'INCOME', amount: 1000 },
        { type: 'INCOME', amount: 0.1 },
        { type: 'INCOME', amount: 0.2 },
        { type: 'REFUND', amount: 300 },
        { type: 'REFUND', amount: 50 },
        { type: 'REFUND', amount: -50 },
        { type: 'EXPENSE', amount: 100 },
        { type: 'PAYROLL', amount: 200 },
      ]),
    ).toEqual({ income: 700.3, refunds: 300, expenses: 100, payroll: 200, net: 400.3 });
  });

  it('reads an empty ledger as zero', () => {
    const zero = { income: 0, refunds: 0, expenses: 0, payroll: 0, net: 0 };
    expect(ledgerTotalsFromSums(undefined)).toEqual(zero);
    expect(ledgerTotalsFromSums({ income: null })).toEqual(zero);
  });
});
