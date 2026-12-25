import type { IEvent } from '@nestjs/cqrs';
import type { EntityManager } from 'typeorm';

const DOMAIN_EVENTS_KEY = 'softy.domainEvents';

/**
 * Collects domain events during an open DB transaction so callers can publish
 * only after the outer commit (publish-after-commit). Events live on
 * `QueryRunner.data` and are discarded automatically on rollback/release if
 * never drained.
 */
export class DomainEventsCollector {
  static collect(manager: EntityManager, event: IEvent): void {
    const queryRunner = manager.queryRunner;
    if (!queryRunner) {
      throw new Error('DomainEventsCollector.collect requires an EntityManager bound to a QueryRunner');
    }
    let bucket = queryRunner.data[DOMAIN_EVENTS_KEY] as IEvent[] | undefined;
    if (!bucket) {
      bucket = [];
      queryRunner.data[DOMAIN_EVENTS_KEY] = bucket;
    }
    bucket.push(event);
  }

  static drain(manager: EntityManager): IEvent[] {
    const queryRunner = manager.queryRunner;
    if (!queryRunner) {
      return [];
    }
    const bucket = queryRunner.data[DOMAIN_EVENTS_KEY] as IEvent[] | undefined;
    if (!bucket?.length) {
      return [];
    }
    queryRunner.data[DOMAIN_EVENTS_KEY] = [];
    return bucket;
  }

  static peekCount(manager: EntityManager): number {
    const bucket = manager.queryRunner?.data?.[DOMAIN_EVENTS_KEY] as IEvent[] | undefined;
    return bucket?.length ?? 0;
  }
}
