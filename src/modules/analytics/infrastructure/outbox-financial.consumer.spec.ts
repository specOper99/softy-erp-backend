import { OutboxFinancialConsumer, CONSUMER_NAME } from './outbox-financial.consumer';
import type { OutboxEventEnvelope } from '../../../common/events/outbox-envelope';
import { DURABLE_FINANCIAL_EVENTS_FLAG } from '../../../common/events/outbox-envelope';
import { TenantContextService } from '../../../common/services/tenant-context.service';

describe('OutboxFinancialConsumer', () => {
  const paymentEnvelope: OutboxEventEnvelope = {
    eventId: 'evt-fin-1',
    eventType: 'PaymentRecordedEvent',
    eventVersion: 1,
    tenantId: 'tenant-1',
    aggregateType: 'booking',
    aggregateId: 'booking-1',
    occurredAt: '2030-01-01T10:00:00.000Z',
    payload: {
      bookingId: 'booking-1',
      amount: 250,
      tenantId: 'tenant-1',
    },
    correlationId: null,
  };

  let consumer: OutboxFinancialConsumer;
  let consumerInbox: { tryClaim: jest.Mock; recordProcessed: jest.Mock };
  let flagsService: { isEnabled: jest.Mock };
  let manager: { query: jest.Mock };
  let dataSource: { transaction: jest.Mock };

  beforeEach(() => {
    manager = { query: jest.fn().mockResolvedValue([]) };
    consumerInbox = {
      tryClaim: jest.fn().mockResolvedValue(true),
      recordProcessed: jest.fn().mockResolvedValue(undefined),
    };
    flagsService = {
      isEnabled: jest.fn().mockReturnValue(true),
    };
    dataSource = {
      transaction: jest.fn(async (cb: (m: typeof manager) => Promise<void>) => cb(manager)),
    };

    consumer = new OutboxFinancialConsumer(dataSource as never, consumerInbox as never, flagsService as never);

    jest.spyOn(TenantContextService, 'run').mockImplementation(async (_tenantId, cb) => cb());
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('applies payment revenue and records inbox on first delivery', async () => {
    await consumer.process(paymentEnvelope);

    expect(flagsService.isEnabled).toHaveBeenCalledWith(DURABLE_FINANCIAL_EVENTS_FLAG, {}, true);
    expect(consumerInbox.tryClaim).toHaveBeenCalledWith(CONSUMER_NAME, paymentEnvelope.eventId, manager);
    expect(manager.query).toHaveBeenCalledWith(expect.stringContaining('ON CONFLICT (tenant_id, date)'), [
      'tenant-1',
      '2030-01-01',
      250,
    ]);
    expect(consumerInbox.recordProcessed).toHaveBeenCalledWith(CONSUMER_NAME, paymentEnvelope.eventId, manager);
  });

  it('applies refund as negative revenue', async () => {
    await consumer.process({
      ...paymentEnvelope,
      eventId: 'evt-fin-refund',
      eventType: 'RefundRecordedEvent',
      payload: { amount: 100 },
    });

    expect(manager.query).toHaveBeenCalledWith(expect.any(String), ['tenant-1', '2030-01-01', -100]);
  });

  it('skips metrics on inbox dedupe', async () => {
    consumerInbox.tryClaim.mockResolvedValue(false);

    await consumer.process(paymentEnvelope);

    expect(manager.query).not.toHaveBeenCalled();
    expect(consumerInbox.recordProcessed).not.toHaveBeenCalled();
  });

  it('no-ops when durable financial kill switch is off', async () => {
    flagsService.isEnabled.mockReturnValue(false);

    await consumer.process(paymentEnvelope);

    expect(consumerInbox.tryClaim).not.toHaveBeenCalled();
    expect(manager.query).not.toHaveBeenCalled();
  });

  it('throws when tenantId is missing', async () => {
    await expect(consumer.process({ ...paymentEnvelope, tenantId: null })).rejects.toThrow(/missing tenantId/);
  });

  it('ignores non-financial event types', async () => {
    await consumer.process({ ...paymentEnvelope, eventType: 'BookingConfirmedEvent' });

    expect(consumerInbox.tryClaim).not.toHaveBeenCalled();
  });
});
