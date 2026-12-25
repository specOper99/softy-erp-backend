import * as dotenv from 'dotenv';
import * as net from 'node:net';
import * as path from 'node:path';
import { TEST_SECRETS } from '../secrets';

export interface TestDbConfig {
  host: string;
  port: number;
  username: string;
  password: string;
  database: string;
}

/** Carries the database of this run from global setup into every test file and worker. */
const DB_CONFIG_ENV = 'SOFTY_TEST_DB_CONFIG';
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);
/** Well-known ports of the databases and Redis servers a developer keeps running with real data. */
const DEVELOPER_PORTS = new Set([5432, 5434, 6379, 9379]);
/** Settings that could point a test at a real service, whatever file or shell they come from. */
const SERVICE_SETTINGS = /^(DATABASE_URL|DB_|REDIS_|S3_|AWS_|MINIO_|MAIL_|VAULT_|SENTRY_|OTEL_)/;

export function publishTestDbConfig(config: TestDbConfig): void {
  process.env[DB_CONFIG_ENV] = JSON.stringify(config);
}

export function readTestDbConfig(): TestDbConfig {
  const raw = process.env[DB_CONFIG_ENV];
  if (!raw) {
    throw new Error('No test database: run these specs through the integration or e2e jest config.');
  }
  return JSON.parse(raw) as TestDbConfig;
}

/**
 * Settings for one test file. backend/.env is never read: it points at the developer's own
 * database and Redis. Tests get .env.test, fixture secrets, and the database of this run.
 */
export function applyTestEnvironment(): void {
  const database = readTestDbConfig();
  for (const key of Object.keys(process.env)) {
    if (SERVICE_SETTINGS.test(key)) delete process.env[key];
  }

  const testEnvFile = path.resolve(__dirname, '../../.env.test');
  dotenv.config({ path: testEnvFile, override: true, quiet: true });
  // `import 'dotenv/config'` (src/database/data-source.ts) reads this file instead of .env.
  process.env.DOTENV_CONFIG_PATH = testEnvFile;
  process.env.DOTENV_CONFIG_QUIET = 'true';

  Object.assign(process.env, {
    NODE_ENV: 'test',
    DB_HOST: database.host,
    DB_PORT: String(database.port),
    DB_USERNAME: database.username,
    DB_PASSWORD: database.password,
    DB_DATABASE: database.database,
    DB_SYNCHRONIZE: 'false',
    DB_LOGGING: 'false',
    REDIS_URL: '',
    VAULT_ENABLED: 'false',
    OTEL_ENABLED: 'false',
    CSRF_ENABLED: 'false',
    ENABLE_BACKGROUND_JOBS: 'false',
    DISABLE_RATE_LIMITING: 'true',
    RATE_LIMIT_ENABLED: 'false',
    // The seeded admin has MFA off; finance and HR routes ask for it by default.
    MFA_REQUIRED_ROLES: '',
    ENCRYPTION_KEY: TEST_SECRETS.ENCRYPTION_KEY,
  });
  process.env.SEED_ADMIN_PASSWORD ||= TEST_SECRETS.SEED_FALLBACK;
  process.env.SEED_STAFF_PASSWORD ||= TEST_SECRETS.SEED_FALLBACK;
  globalThis.__DB_CONFIG__ = database;
}

interface Target {
  host: string;
  port: number;
}

/** Reads the target out of the forms net.Socket.connect accepts; undefined for a unix socket. */
function connectTarget(args: unknown[]): Target | undefined {
  const [first, second] = args;
  if (Array.isArray(first)) return connectTarget(first);
  if (typeof first === 'object' && first !== null) {
    const options = first as { path?: string; host?: string; port?: number | string };
    return options.path ? undefined : { host: options.host || 'localhost', port: Number(options.port) };
  }
  const port = Number(first);
  return Number.isNaN(port) ? undefined : { host: typeof second === 'string' ? second : 'localhost', port };
}

export function assertAllowedTarget({ host, port }: Target, database: Target): void {
  if (host === database.host && port === database.port) return;
  if (!LOOPBACK_HOSTS.has(host)) {
    throw new Error(`Test tried to leave this machine: ${host}:${port}. Fake the remote side instead.`);
  }
  if (DEVELOPER_PORTS.has(port)) {
    throw new Error(`Test tried to use ${host}:${port}, which may hold real data. Use the test container instead.`);
  }
}

const ORIGINAL_CONNECT = Symbol.for('softy.test.originalConnect');
type GuardedPrototype = { connect: (...args: unknown[]) => unknown; [ORIGINAL_CONNECT]?: (...a: unknown[]) => unknown };

/** Lets tests open sockets only to this machine, and never to a developer's Postgres or Redis. */
export function installNetworkGuard(): void {
  const prototype = net.Socket.prototype as unknown as GuardedPrototype;
  const original = prototype[ORIGINAL_CONNECT] ?? prototype.connect;
  const database = readTestDbConfig();
  prototype[ORIGINAL_CONNECT] = original;
  prototype.connect = function guardedConnect(this: unknown, ...args: unknown[]) {
    const target = connectTarget(args);
    if (target) assertAllowedTarget(target, database);
    return original.apply(this, args);
  };
}

export function removeNetworkGuard(): void {
  const prototype = net.Socket.prototype as unknown as GuardedPrototype;
  const original = prototype[ORIGINAL_CONNECT];
  if (!original) return;
  prototype.connect = original;
  delete prototype[ORIGINAL_CONNECT];
}

/** Every Postgres client must talk to the database this run started, whatever port another one uses. */
export function installDatabaseGuard(): void {
  // Required here so the class patched is the one in the module registry of the current test file.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { Client } = require('pg') as {
    Client: { prototype: { connect: (this: Target, ...args: unknown[]) => unknown } };
  };
  const database = readTestDbConfig();
  const connect = Client.prototype.connect;
  Client.prototype.connect = function guardedConnect(...args) {
    if (this.host !== database.host || this.port !== database.port) {
      throw new Error(`Refusing Postgres at ${this.host}:${this.port}: it is not the test database of this run.`);
    }
    return connect.apply(this, args);
  };
}
