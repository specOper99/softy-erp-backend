import type { IEvent } from '@nestjs/cqrs';
import type { EntityManager } from 'typeorm';
import { TenantContextService } from '../services/tenant-context.service';
import { DomainEventsCollector } from './domain-events.collector';
import { TenantScopedManager } from './tenant-scoped-manager';

describe('TenantScopedManager publish-after-commit', () => {
  beforeEach(() => {
    jest.spyOn(TenantContextService, 'getTenantIdOrThrow').mockReturnValue('tenant-1');
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  function createQueryRunner() {
    const queryRunner = {
      connect: jest.fn(),
      startTransaction: jest.fn(),
      commitTransaction: jest.fn(),
      rollbackTransaction: jest.fn(),
      release: jest.fn(),
      isTransactionActive: true,
      data: {} as Record<string, unknown>,
      manager: {} as EntityManager,
    };
    queryRunner.manager = {
      queryRunner,
    } as unknown as EntityManager;
    return queryRunner;
  }

  it('publishes collected events only after successful commit', async () => {
    const publish = jest.fn();
    const queryRunner = createQueryRunner();
    const dataSource = {
      createQueryRunner: jest.fn().mockReturnValue(queryRunner),
    } as never;

    const manager = new TenantScopedManager(dataSource, { publish } as never);
    const event = { type: 'test' } as unknown as IEvent;

    await manager.run(async (em) => {
      DomainEventsCollector.collect(em, event);
      return 'ok';
    });

    expect(queryRunner.commitTransaction).toHaveBeenCalled();
    expect(publish).toHaveBeenCalledWith(event);
    expect(queryRunner.rollbackTransaction).not.toHaveBeenCalled();
  });

  it('discards collected events on rollback (no publish)', async () => {
    const publish = jest.fn();
    const queryRunner = createQueryRunner();
    const dataSource = {
      createQueryRunner: jest.fn().mockReturnValue(queryRunner),
    } as never;

    const manager = new TenantScopedManager(dataSource, { publish } as never);
    const event = { type: 'test' } as unknown as IEvent;

    await expect(
      manager.run(async (em) => {
        DomainEventsCollector.collect(em, event);
        throw new Error('force rollback');
      }),
    ).rejects.toThrow('force rollback');

    expect(queryRunner.rollbackTransaction).toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
    expect(queryRunner.commitTransaction).not.toHaveBeenCalled();
  });
});
