import type { StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { toErrorMessage } from '../../src/common/utils/error.util';
import { publishTestDbConfig, type TestDbConfig } from './test-environment';

/**
 * CI may bring its own throwaway Postgres (a service container). On a developer machine the same
 * switch would run migrations and seeds against whatever DB_* points at, so it is refused there.
 */
function readCiDatabase(): TestDbConfig {
  if (process.env.CI !== 'true') {
    throw new Error('An existing database may be used in CI only (CI=true). Locally the tests start their own.');
  }
  const {
    DB_HOST: host,
    DB_PORT: port,
    DB_USERNAME: username,
    DB_PASSWORD: password,
    DB_DATABASE: database,
  } = process.env;
  if (!host || !port || !username || password === undefined || !database) {
    throw new Error('Set DB_HOST, DB_PORT, DB_USERNAME, DB_PASSWORD and DB_DATABASE to use an existing database.');
  }
  if (!/test/i.test(database)) {
    throw new Error(`Refusing to run tests against non-test database: ${database}.`);
  }
  return { host, port: Number.parseInt(port, 10), username, password, database };
}

async function startContainer(): Promise<StartedPostgreSqlContainer> {
  // Ryuk's connection keeps the process alive after the run; global teardown stops the container.
  process.env.TESTCONTAINERS_RYUK_DISABLED ??= 'true';
  try {
    return await new PostgreSqlContainer('postgres:15-alpine')
      .withDatabase('test_db')
      .withUsername('test_user')
      .withPassword('test_password')
      .start();
  } catch (error) {
    throw new Error(`These tests need Docker to start a throwaway PostgreSQL: ${toErrorMessage(error)}`, {
      cause: error,
    });
  }
}

/** Provides the database of this run and announces it to the test files. */
export async function provideTestDatabase(useExisting: boolean): Promise<TestDbConfig> {
  let config: TestDbConfig;
  if (useExisting) {
    config = readCiDatabase();
  } else {
    const container = await startContainer();
    globalThis.__POSTGRES_CONTAINER__ = container;
    config = {
      host: container.getHost(),
      port: container.getPort(),
      username: container.getUsername(),
      password: container.getPassword(),
      database: container.getDatabase(),
    };
  }
  publishTestDbConfig(config);
  return config;
}

export async function stopTestDatabase(): Promise<void> {
  await globalThis.__POSTGRES_CONTAINER__?.stop();
  globalThis.__POSTGRES_CONTAINER__ = undefined;
}
