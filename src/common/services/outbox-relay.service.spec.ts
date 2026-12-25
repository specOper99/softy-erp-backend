import { getQueueToken } from '@nestjs/bullmq';
import type { TestingModule } from '@nestjs/testing';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { OutboxEvent, OutboxStatus } from '../entities/outbox-event.entity';
import {
  DURABLE_FINANCIAL_EVENTS_FLAG,
  DURABLE_MAIL_EVENTS_FLAG,
  OUTBOX_EVENTS_QUEUE,
  type OutboxEventEnvelope,
} from '../events/outbox-envelope';
import { FlagsService } from '../flags/flags.service';
import { OUTBOX_MAIL_CONSUMER, OUTBOX_WEBHOOK_CONSUMER } from '../outbox/outbox-consumer.port';
import { OUTBOX_INCENTIVE_CONSUMER, OutboxDispatcher, OutboxRelayService } from './outbox-relay.service';

describe('OutboxRelayService', () => {
  let service: OutboxRelayService;

  const pendingEvent = {
    id: 'evt-1',
    type: 'PaymentRecordedEvent',
    aggregateId: 'b-1',
    payload: { tenantId: 't-1' },
    status: OutboxStatus.PENDING,
    retryCount: 0,
    createdAt: new Date(),
  } as unknown as OutboxEvent;

  const mockOutboxRepository = {
    save: jest.fn().mockImplementation(async (event: OutboxEvent) => event),
    update: jest.fn().mockResolvedValue({ affected: 1 }),
  };

  const mockQueryBuilder = {
    where: jest.fn().mockReturnThis(),
    andWhere: jest.fn().mockReturnThis(),
    orderBy: jest.fn().mockReturnThis(),
    limit: jest.fn().mockReturnThis(),
    setLock: jest.fn().mockReturnThis(),
    setOnLocked: jest.fn().mockReturnThis(),
    getMany: jest.fn().mockResolvedValue([pendingEvent]),
  };

  const mockTransactionalOutboxRepository = {
    createQueryBuilder: jest.fn().mockReturnValue(mockQueryBuilder),
    save: jest.fn().mockImplementation(async (events: OutboxEvent[]) => events),
  };

  const mockDataSource = {
    transaction: jest
      .fn()
      .mockImplementation(
        async (
          callback: (manager: { getRepository: () => typeof mockTransactionalOutboxRepository }) => Promise<unknown>,
        ) => callback({ getRepository: () => mockTransactionalOutboxRepository }),
      ),
  };

  const mockQueue = {
    add: jest.fn().mockResolvedValue({ id: 'job-1' }),
    getFailed: jest.fn().mockResolvedValue([]),
  };

  const mockFlagsService = {
    isEnabled: jest.fn().mockReturnValue(true),
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        OutboxRelayService,
        { provide: getRepositoryToken(OutboxEvent), useValue: mockOutboxRepository },
        { provide: DataSource, useValue: mockDataSource },
        { provide: getQueueToken(OUTBOX_EVENTS_QUEUE), useValue: mockQueue },
        { provide: FlagsService, useValue: mockFlagsService },
      ],
    }).compile();

    service = module.get(OutboxRelayService);
    jest.clearAllMocks();
    mockFlagsService.isEnabled.mockReturnValue(true);
    mockQueryBuilder.getMany.mockResolvedValue([{ ...pendingEvent }]);
    mockTransactionalOutboxRepository.save.mockImplementation(async (events: OutboxEvent[]) => events);
  });

  it('dispatches events to BullMQ with jobId=eventId', async () => {
    await service.processOutbox();

    expect(mockQueue.add).toHaveBeenCalledWith(
      'PaymentRecordedEvent',
      expect.objectContaining({ eventId: 'evt-1' }),
      expect.objectContaining({ jobId: 'evt-1' }),
    );
    expect(mockOutboxRepository.save).toHaveBeenCalledWith(
      expect.objectContaining({ status: OutboxStatus.DISPATCHED }),
    );
    expect(mockDataSource.transaction).toHaveBeenCalledTimes(1);
    expect(mockQueryBuilder.setLock).toHaveBeenCalledWith('pessimistic_write');
  });

  it('marks FAILED when all durable kill switches are off (no dual-delivery backlog)', async () => {
    mockFlagsService.isEnabled.mockImplementation((flag: string) => {
      if (flag === DURABLE_FINANCIAL_EVENTS_FLAG || flag === DURABLE_MAIL_EVENTS_FLAG) {
        return false;
      }
      return true;
    });

    await service.processOutbox();

    expect(mockQueue.add).not.toHaveBeenCalled();
    expect(mockOutboxRepository.save).toHaveBeenCalledWith(
      expect.objectContaining({
        status: OutboxStatus.FAILED,
        error: 'skipped: durable kill switch off',
      }),
    );
  });

  it('still relays when at least one category kill switch remains on (ON→partial OFF)', async () => {
    // PaymentRecorded is financial + mail. Financial OFF, mail ON → leave PENDING path and dispatch.
    mockFlagsService.isEnabled.mockImplementation((flag: string) => {
      if (flag === DURABLE_FINANCIAL_EVENTS_FLAG) return false;
      if (flag === DURABLE_MAIL_EVENTS_FLAG) return true;
      return true;
    });

    await service.processOutbox();

    expect(mockQueue.add).toHaveBeenCalled();
    expect(mockOutboxRepository.save).toHaveBeenCalledWith(
      expect.objectContaining({ status: OutboxStatus.DISPATCHED }),
    );
  });

  it('ON→OFF before dispatch marks FAILED with kill-switch reason (recoverable via replay)', async () => {
    mockFlagsService.isEnabled.mockReturnValue(false);

    await service.processOutbox();

    expect(mockQueue.add).not.toHaveBeenCalled();
    expect(mockOutboxRepository.save).toHaveBeenCalledWith(
      expect.objectContaining({
        status: OutboxStatus.FAILED,
        error: 'skipped: durable kill switch off',
      }),
    );
  });

  it('skips when queue is not configured', async () => {
    const module = await Test.createTestingModule({
      providers: [
        OutboxRelayService,
        { provide: getRepositoryToken(OutboxEvent), useValue: mockOutboxRepository },
        { provide: DataSource, useValue: mockDataSource },
      ],
    }).compile();
    const noQueueService = module.get(OutboxRelayService);

    await noQueueService.processOutbox();

    expect(mockQueryBuilder.getMany).not.toHaveBeenCalled();
  });

  it('dead-letters events whose BullMQ job used up its attempts and frees the job id for a replay', async () => {
    const job = { id: 'evt-9', name: 'PaymentRecordedEvent', failedReason: 'SMTP down', remove: jest.fn() };
    mockQueue.getFailed.mockResolvedValueOnce([job]);

    await service.processOutbox();

    expect(mockOutboxRepository.update).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'evt-9' }),
      expect.objectContaining({ status: OutboxStatus.DEAD_LETTER, error: 'SMTP down' }),
    );
    expect(job.remove).toHaveBeenCalledTimes(1);
  });

  it('keeps the failed job when the outbox row could not be updated', async () => {
    const job = { id: 'evt-9', name: 'PaymentRecordedEvent', failedReason: 'SMTP down', remove: jest.fn() };
    mockQueue.getFailed.mockResolvedValueOnce([job]);
    mockOutboxRepository.update.mockRejectedValueOnce(new Error('database down'));

    await service.processOutbox();

    expect(job.remove).not.toHaveBeenCalled();
    expect(mockQueue.add).toHaveBeenCalled();
  });

  describe('without a queue (ENABLE_BACKGROUND_JOBS=false)', () => {
    const createInProcessRelay = async (dispatch: jest.Mock): Promise<OutboxRelayService> => {
      const module = await Test.createTestingModule({
        providers: [
          OutboxRelayService,
          { provide: getRepositoryToken(OutboxEvent), useValue: mockOutboxRepository },
          { provide: DataSource, useValue: mockDataSource },
          { provide: OutboxDispatcher, useValue: { dispatch } },
        ],
      }).compile();
      return module.get(OutboxRelayService);
    };

    it('runs the consumers in process', async () => {
      const dispatch = jest.fn().mockResolvedValue(undefined);
      const relay = await createInProcessRelay(dispatch);

      await relay.processOutbox();

      expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ eventId: 'evt-1', tenantId: 't-1' }));
      expect(mockOutboxRepository.save).toHaveBeenCalledWith(
        expect.objectContaining({ status: OutboxStatus.DISPATCHED }),
      );
    });

    it('retries later when a consumer fails', async () => {
      const relay = await createInProcessRelay(jest.fn().mockRejectedValue(new Error('SMTP down')));

      await relay.processOutbox();

      expect(mockOutboxRepository.save).toHaveBeenCalledWith(
        expect.objectContaining({
          status: OutboxStatus.PENDING,
          retryCount: 1,
          error: 'SMTP down',
          nextAttemptAt: expect.any(Date),
        }),
      );
    });
  });
});

describe('OutboxDispatcher', () => {
  const envelope: OutboxEventEnvelope = {
    eventId: 'evt-1',
    eventType: 'BookingConfirmedEvent',
    eventVersion: 1,
    tenantId: 't-1',
    aggregateType: 'Booking',
    aggregateId: 'b-1',
    occurredAt: '2030-01-01T10:00:00.000Z',
    payload: {},
    correlationId: null,
  };

  const createDispatcher = (consumers: Map<symbol, { process: jest.Mock }>): OutboxDispatcher => {
    const inboxRepository = { findOne: jest.fn().mockResolvedValue(null), save: jest.fn() };
    const dataSource = {
      transaction: jest.fn(async (callback: (manager: unknown) => Promise<void>) =>
        callback({ getRepository: () => inboxRepository }),
      ),
    };
    const moduleRef = {
      get: (token: symbol) => {
        const consumer = consumers.get(token);
        if (!consumer) throw new Error('not registered');
        return consumer;
      },
    };
    return new OutboxDispatcher(dataSource as never, moduleRef as never);
  };

  it('still delivers webhooks when mail fails, then fails the event for a retry', async () => {
    const mail = { process: jest.fn().mockRejectedValue(new Error('SMTP down')) };
    const webhook = { process: jest.fn().mockResolvedValue(undefined) };
    const dispatcher = createDispatcher(
      new Map([
        [OUTBOX_MAIL_CONSUMER, mail],
        [OUTBOX_WEBHOOK_CONSUMER, webhook],
      ]),
    );

    await expect(dispatcher.dispatch(envelope)).rejects.toThrow(/failed for mail: SMTP down$/);
    expect(webhook.process).toHaveBeenCalledWith(envelope);
  });

  it('awards incentives on booking completion', async () => {
    const incentive = { process: jest.fn().mockResolvedValue(undefined) };
    const dispatcher = createDispatcher(new Map([[OUTBOX_INCENTIVE_CONSUMER, incentive]]));

    await dispatcher.dispatch({ ...envelope, eventType: 'BookingCompletedEvent' });

    expect(incentive.process).toHaveBeenCalledTimes(1);
  });
});
