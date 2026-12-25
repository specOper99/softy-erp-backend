import { DataSource } from 'typeorm';
import { addTransactionalDataSource } from 'typeorm-transactional';
import { ALL_ENTITIES } from '../../src/database/data-source';
import { readTestDbConfig } from './test-environment';

let created = 0;

/**
 * A DataSource on the migrated database of this run, with every entity the application has.
 * Registered with typeorm-transactional as in AppModule, because that changes how repositories find their manager.
 */
export function createTestDataSource(): DataSource {
  return addTransactionalDataSource({
    // Not 'default', which AppModule would pick up as its own.
    name: `test-${++created}`,
    dataSource: new DataSource({
      type: 'postgres',
      ...readTestDbConfig(),
      entities: ALL_ENTITIES,
      synchronize: false,
    }),
  });
}
