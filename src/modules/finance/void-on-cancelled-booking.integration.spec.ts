import type { DataSource } from 'typeorm';
import { createTestDataSource } from '../../../test/utils/create-test-datasource';
import { createFinanceHarness, seedBooking, seedLedgerRow, seedTenant } from '../../../test/utils/finance-harness';
import { TenantContextService } from '../../common/services/tenant-context.service';
import { BookingStatus } from '../bookings/domain/enums/booking-status.enum';
import type { FinanceService } from './application/finance.service';
import { Transaction } from './domain/entities/transaction.entity';
import { TransactionType } from './domain/enums/transaction-type.enum';

describe('Voiding a payment of a cancelled booking (real database)', () => {
  let dataSource: DataSource;
  let finance: FinanceService;
  let tenantId: string;

  beforeAll(async () => {
    dataSource = await createTestDataSource().initialize();
    finance = createFinanceHarness(dataSource).financeService;
    tenantId = await seedTenant(dataSource);
  });
  afterAll(async () => dataSource?.destroy());

  const seed = async (status: BookingStatus, ...rows: Array<[TransactionType, number]>) => {
    const booking = await seedBooking(dataSource, tenantId, { status });
    const ledger: Transaction[] = [];
    for (const [type, amount] of rows) {
      ledger.push(
        await seedLedgerRow(dataSource, tenantId, {
          type,
          amount,
          bookingId: booking.id,
          transactionDate: '2026-01-10',
        }),
      );
    }
    return { booking, ledger };
  };
  const voidRow = (row: Transaction) =>
    TenantContextService.run(tenantId, () => finance.voidTransaction(row.id, { reason: 'Typing mistake' } as never));
  const countRows = (bookingId: string) => dataSource.getRepository(Transaction).countBy({ bookingId });

  it.each([
    ['the payment', 0],
    ['the reversal made by the cancellation', 1],
  ])('refuses to void %s, and writes nothing', async (_what, index) => {
    const { booking, ledger } = await seed(
      BookingStatus.CANCELLED,
      [TransactionType.INCOME, 500],
      [TransactionType.REFUND, 500],
    );
    await expect(voidRow(ledger[index]!)).rejects.toMatchObject({
      status: 409,
      message: 'finance.void_on_cancelled_booking',
    });
    expect(await countRows(booking.id)).toBe(2);
  });

  it('allows a void that repairs a cancelled booking left with income', async () => {
    const { booking, ledger } = await seed(BookingStatus.CANCELLED, [TransactionType.INCOME, 500]);
    await voidRow(ledger[0]!);
    expect(await countRows(booking.id)).toBe(2);
    await expect(voidRow(ledger[0]!)).rejects.toThrow('finance.transaction_already_voided');
  });
});
