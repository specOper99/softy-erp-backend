import 'reflect-metadata';
import { TEST_SECRETS } from '../../test/secrets';
import { resolveDatabaseConnectionConfig, resolveReplicaConnectionConfigs } from './db-config';

const DB_FIXTURE = TEST_SECRETS.DB_PASSWORD;
const DB_FIXTURE_HASH = `${DB_FIXTURE.slice(0, 5)}#${DB_FIXTURE.slice(5)}`;

describe('db-config', () => {
  it('uses split DB_* configuration when all required values are present', () => {
    const config = resolveDatabaseConnectionConfig({
      DB_HOST: 'postgres',
      DB_PORT: '5433',
      DB_USERNAME: 'softy',
      DB_PASSWORD: DB_FIXTURE,
      DB_DATABASE: 'softy_erp',
    });

    expect(config).toEqual({
      host: 'postgres',
      port: 5433,
      username: 'softy',
      password: DB_FIXTURE,
      database: 'softy_erp',
    });
  });

  it('falls back to DATABASE_URL when split DB_* configuration is absent', () => {
    const encoded = encodeURIComponent(DB_FIXTURE_HASH);
    const config = resolveDatabaseConnectionConfig({
      DATABASE_URL: `postgresql://softy:${encoded}@db.internal:6543/softy_erp`,
    });

    expect(config).toEqual({
      host: 'db.internal',
      port: 6543,
      username: 'softy',
      password: DB_FIXTURE_HASH,
      database: 'softy_erp',
    });
  });

  it('prefers complete split DB_* configuration over DATABASE_URL', () => {
    const config = resolveDatabaseConnectionConfig({
      DATABASE_URL: `postgresql://url_user:${encodeURIComponent(DB_FIXTURE)}@db.internal:6543/from_url`,
      DB_HOST: 'postgres',
      DB_PORT: '5432',
      DB_USERNAME: 'env_user',
      DB_PASSWORD: DB_FIXTURE,
      DB_DATABASE: 'from_env',
    });

    expect(config).toEqual({
      host: 'postgres',
      port: 5432,
      username: 'env_user',
      password: DB_FIXTURE,
      database: 'from_env',
    });
  });

  it('throws in production when DB_* configuration is incomplete', () => {
    expect(() =>
      resolveDatabaseConnectionConfig({
        NODE_ENV: 'production',
        DB_HOST: 'postgres',
      }),
    ).toThrow('SECURITY: incomplete DB_* configuration');
  });

  it('rejects invalid DATABASE_URL protocols', () => {
    expect(() =>
      resolveDatabaseConnectionConfig({
        DATABASE_URL: `mysql://softy:${encodeURIComponent(DB_FIXTURE)}@db.internal:3306/softy_erp`,
      }),
    ).toThrow('Invalid DATABASE_URL protocol');
  });

  it('builds replica configs from DB_REPLICA_* with primary credential fallback', () => {
    const replicas = resolveReplicaConnectionConfigs({
      DATABASE_URL: `postgresql://softy:${encodeURIComponent(DB_FIXTURE_HASH)}@db.internal:6543/softy_erp`,
      DB_REPLICA_HOSTS: 'replica-a.internal, replica-b.internal ',
      DB_REPLICA_PORT: '7654',
    });

    expect(replicas).toEqual([
      {
        host: 'replica-a.internal',
        port: 7654,
        username: 'softy',
        password: DB_FIXTURE_HASH,
        database: 'softy_erp',
      },
      {
        host: 'replica-b.internal',
        port: 7654,
        username: 'softy',
        password: DB_FIXTURE_HASH,
        database: 'softy_erp',
      },
    ]);
  });
});
