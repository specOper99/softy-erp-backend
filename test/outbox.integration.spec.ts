import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import type { DataSource, Repository } from 'typeorm';
import type { OutboxEvent } from '../src/common/entities/outbox-event.entity';
import { OutboxStatus } from '../src/common/entities/outbox-event.entity';
import { OutboxRelayService } from '../src/common/services/outbox-relay.service';
import { createTestDataSource } from './utils/create-test-datasource';

describe('Transactional Outbox Integration', () => {
  let dataSource: DataSource;
  let outboxRepository: Repository<OutboxEvent>;
  let relayService: OutboxRelayService;
  const queue = { add: jest.fn().mockResolvedValue({}), getFailed: jest.fn().mockResolvedValue([]) };

  beforeAll(async () => {
    dataSource = await createTestDataSource().initialize();

    outboxRepository = dataSource.getRepository('OutboxEvent') as Repository<OutboxEvent>;
    relayService = new OutboxRelayService(outboxRepository, dataSource, queue as never);
  });

  afterAll(async () => {
    if (dataSource?.isInitialized) {
      await outboxRepository.createQueryBuilder().delete().execute();
    }
    await dataSource?.destroy();
  });

  beforeEach(async () => {
    if (dataSource?.isInitialized) {
      await outboxRepository.createQueryBuilder().delete().execute();
    }
  });

  it('should save OutboxEvent within a transaction', async () => {
    const aggregateId = 'user-123';

    await dataSource.transaction(async (manager) => {
      const event = manager.create('OutboxEvent', {
        aggregateId,
        type: 'UserCreated',
        payload: { email: 'test@example.com' },
      });
      await manager.save(event);
    });

    const savedEvent = await outboxRepository.findOne({
      where: { aggregateId },
    });
    expect(savedEvent).toBeDefined();
    expect(savedEvent?.status).toBe(OutboxStatus.PENDING);
  });

  it('should generic relay service process pending events', async () => {
    // 1. Seed a pending event
    const event = outboxRepository.create({
      aggregateId: 'relay-test-1',
      type: 'TestEvent',
      payload: { foo: 'bar' },
      status: OutboxStatus.PENDING,
    });
    await outboxRepository.save(event);

    // 2. Trigger relay
    await relayService.processOutbox();

    // 3. Verify processed
    const processedEvent = await outboxRepository.findOne({
      where: { id: event.id },
    });
    expect(processedEvent?.status).toBe(OutboxStatus.DISPATCHED);
    expect(queue.add).toHaveBeenCalledWith(
      'TestEvent',
      expect.objectContaining({ eventId: event.id }),
      expect.anything(),
    );
  });
});
