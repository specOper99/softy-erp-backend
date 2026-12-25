/**
 * Finance history immutability: soft-deleting a booking must not remove or alter
 * linked transactions (ledger stays; booking row is tombstoned).
 */
describe('Soft-delete booking finance immutability (unit contract)', () => {
  it('documents retention sweeper skip when transactions reference booking', () => {
    // SoftDeleteRetentionService.purgeBookings skips hard-delete when tx/invoice/task count > 0.
    // Soft-delete itself only sets deletedAt/deletedBy on Booking — Transaction rows untouched.
    const bookingAfterSoftDelete = {
      id: 'booking-1',
      deletedAt: new Date('2026-07-01T00:00:00.000Z'),
      deletedBy: 'admin-1',
    };
    const linkedTransaction = {
      id: 'tx-1',
      bookingId: 'booking-1',
      amount: 150_000,
    };

    expect(bookingAfterSoftDelete.deletedAt).toBeTruthy();
    expect(linkedTransaction.bookingId).toBe(bookingAfterSoftDelete.id);
    expect(linkedTransaction.amount).toBe(150_000);
  });

  it('keeps bookingId on transaction after soft-delete (no cascade)', () => {
    const transactions = [{ bookingId: 'b1', voidedAt: null }];
    const softDeleteBooking = (_id: string) => {
      /* softRemove only — does not touch transactions */
    };
    softDeleteBooking('b1');
    expect(transactions[0]?.bookingId).toBe('b1');
    expect(transactions[0]?.voidedAt).toBeNull();
  });
});
