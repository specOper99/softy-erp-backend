import type { DataSource } from 'typeorm';
import { patchTypeOrmMigrationOrdering } from '../src/database/patch-typeorm-migration-order';
import { provideTestDatabase, stopTestDatabase } from './utils/test-database';
import { applyTestEnvironment } from './utils/test-environment';

/**
 * TypeORM 0.3.x + pg@8.12+ emit a "Calling client.query() when the client is
 * already executing a query" DeprecationWarning when running DDL-heavy
 * migrations. The underlying call order is safe — TypeORM queues correctly —
 * but pg@8 warns preemptively. Override process.emitWarning (the emission
 * point, before Node's default stderr handler runs) to filter only this
 * known-safe deprecation and keep CI output readable.
 */
const _originalEmitWarning = process.emitWarning.bind(process);
// @ts-expect-error — overriding built-in with compatible signature
process.emitWarning = (warning: string | Error, ...args: Parameters<typeof process.emitWarning>) => {
  const message = typeof warning === 'string' ? warning : (warning?.message ?? '');
  if (message.includes('client.query()') && message.includes('already executing a query')) {
    return; // suppress TypeORM/pg@8 migration DDL queue warning
  }
  return _originalEmitWarning(warning, ...(args as unknown as []));
};

patchTypeOrmMigrationOrdering();

/** Starts and migrates the database shared by all files of an integration or e2e run. */
export default async function globalSetup() {
  await provideTestDatabase(
    process.env.INTEGRATION_USE_EXISTING_DB === 'true' || process.env.E2E_USE_EXISTING_DB === 'true',
  );
  applyTestEnvironment();

  // Loaded after the environment is set, because it reads the connection settings on import.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const dataSource = require('../src/database/data-source').default as DataSource;
  try {
    await dataSource.initialize();
    await dataSource.query('CREATE EXTENSION IF NOT EXISTS "uuid-ossp"');
    await dataSource.runMigrations();
  } catch (error) {
    await stopTestDatabase();
    throw error;
  } finally {
    if (dataSource.isInitialized) await dataSource.destroy();
  }
}
