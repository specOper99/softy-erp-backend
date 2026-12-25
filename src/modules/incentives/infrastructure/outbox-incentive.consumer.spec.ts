import type { OutboxEventEnvelope } from '../../../common/events/outbox-envelope';
import { OutboxIncentiveConsumer } from './outbox-incentive.consumer';

describe('OutboxIncentiveConsumer', () => {
  const manager = {};
  const envelope: OutboxEventEnvelope = {
    eventId: 'evt-1',
    eventType: 'BookingCompletedEvent',
    eventVersion: 1,
    tenantId: 'tenant-1',
    aggregateType: 'Booking',
    aggregateId: 'booking-1',
    occurredAt: '2030-01-01T10:00:00.000Z',
    payload: {},
    correlationId: null,
  };

  const setup = (claimed: boolean) => {
    const accrueForCompletedBooking = jest.fn().mockResolvedValue(undefined);
    const consumer = new OutboxIncentiveConsumer(
      { transaction: async (callback: (m: unknown) => Promise<void>) => callback(manager) } as never,
      { tryClaim: jest.fn().mockResolvedValue(claimed) } as never,
      { accrueForCompletedBooking } as never,
    );
    return { consumer, accrueForCompletedBooking };
  };

  it('awards points for a completed booking', async () => {
    const { consumer, accrueForCompletedBooking } = setup(true);
    await consumer.process(envelope);
    expect(accrueForCompletedBooking).toHaveBeenCalledWith('booking-1', manager);
  });

  it('ignores duplicates and other events', async () => {
    const duplicate = setup(false);
    await duplicate.consumer.process(envelope);
    expect(duplicate.accrueForCompletedBooking).not.toHaveBeenCalled();

    const other = setup(true);
    await other.consumer.process({ ...envelope, eventType: 'BookingConfirmedEvent' });
    expect(other.accrueForCompletedBooking).not.toHaveBeenCalled();
  });
});
