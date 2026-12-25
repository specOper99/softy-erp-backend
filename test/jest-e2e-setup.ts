import { EventEmitter } from 'node:events';
import * as promClient from 'prom-client';

/**
 * E2E-specific Jest setup. Environment and guards come from jest-environment-setup.ts, which runs first.
 * Mocks background processes (cron, Redis, S3) so they do not hang the suite.
 *
 * Helpers are function declarations so Jest-hoisted mock factories can close over them
 * without require() (eslint) or deep nesting (Sonar S2004 / S2094).
 */

type MockCtor<T extends object = object> = new (...args: unknown[]) => T;
type RedisLike = EventEmitter & Record<string, unknown>;

function mockCtor<T extends object = object>(label: string): MockCtor<T> {
  return class MockStub {
    readonly __mockLabel = label;
    constructor(public readonly input?: unknown) {}
  } as unknown as MockCtor<T>;
}

function delayedNull(ms: number): () => Promise<null> {
  return () => new Promise((resolve) => setTimeout(() => resolve(null), ms));
}

function attachRedisCoreMethods(instance: RedisLike): void {
  instance.on = jest.fn();
  instance.once = jest.fn();
  instance.status = 'ready';
  instance.connect = jest.fn().mockResolvedValue(undefined);
  instance.ping = jest.fn().mockResolvedValue('PONG');
  instance.quit = jest.fn().mockResolvedValue('OK');
  instance.disconnect = jest.fn();
  instance.sendCommand = jest.fn().mockResolvedValue({});
  instance.info = jest.fn().mockResolvedValue('redis_version:7.0.0');
  instance.defineCommand = jest.fn(function defineCommand(name: string) {
    instance[name] = jest.fn().mockResolvedValue([]);
  });
}

function attachRedisKeyMethods(instance: RedisLike): void {
  instance.set = jest.fn().mockResolvedValue('OK');
  instance.get = jest.fn().mockResolvedValue(null);
  instance.del = jest.fn().mockResolvedValue(0);
  instance.exists = jest.fn().mockResolvedValue(0);
  instance.eval = jest.fn().mockResolvedValue(1);
  instance.expire = jest.fn().mockResolvedValue(1);
  instance.ttl = jest.fn().mockResolvedValue(-1);
  instance.incr = jest.fn().mockResolvedValue(1);
  instance.decr = jest.fn().mockResolvedValue(0);
  instance.keys = jest.fn().mockResolvedValue([]);
  instance.flushdb = jest.fn().mockResolvedValue('OK');
}

function attachRedisHashListMethods(instance: RedisLike): void {
  instance.hset = jest.fn().mockResolvedValue(1);
  instance.hget = jest.fn().mockResolvedValue(null);
  instance.hgetall = jest.fn().mockResolvedValue({});
  instance.sadd = jest.fn().mockResolvedValue(1);
  instance.srem = jest.fn().mockResolvedValue(1);
  instance.smembers = jest.fn().mockResolvedValue([]);
  instance.sismember = jest.fn().mockResolvedValue(0);
  instance.lpush = jest.fn().mockResolvedValue(1);
  instance.rpop = jest.fn().mockResolvedValue(null);
  instance.llen = jest.fn().mockResolvedValue(0);
}

function attachRedisSortedSetMethods(instance: RedisLike): void {
  instance.zadd = jest.fn().mockResolvedValue(1);
  instance.zrem = jest.fn().mockResolvedValue(1);
  instance.zrange = jest.fn().mockResolvedValue([]);
  instance.zrangebyscore = jest.fn().mockResolvedValue([]);
  instance.zcard = jest.fn().mockResolvedValue(0);
  // BullMQ blocking pops — short delay avoids busy-loop while still resolving.
  instance.bzpopmin = jest.fn().mockImplementation(delayedNull(50));
  instance.bzpopmax = jest.fn().mockImplementation(delayedNull(50));
  instance.zpopmin = jest.fn().mockResolvedValue([]);
  instance.zpopmax = jest.fn().mockResolvedValue([]);
}

/**
 * Proper constructor (not a factory returning a detached object) so
 * `instanceof Redis` / `instanceof Cluster` in @nest-lab/throttler-storage-redis
 * succeeds. A plain Object.create(...) return made the first check fail and the
 * second throw: "Right-hand side of 'instanceof' is not an object" (Cluster was
 * missing from the mock).
 */
class MockRedis extends EventEmitter {
  constructor(..._args: unknown[]) {
    super();
    const instance = this as unknown as RedisLike;
    attachRedisCoreMethods(instance);
    attachRedisKeyMethods(instance);
    attachRedisHashListMethods(instance);
    attachRedisSortedSetMethods(instance);
    instance.duplicate = jest.fn().mockImplementation(() => new MockRedis());
  }
}

function createMemoryRedisStore() {
  return Promise.resolve({
    store: 'memory',
    set: jest.fn(),
    get: jest.fn(),
    del: jest.fn(),
    reset: jest.fn(),
    mset: jest.fn(),
    mget: jest.fn(),
    mdel: jest.fn(),
    keys: jest.fn(),
    ttl: jest.fn(),
  });
}

class MockS3Client {
  readonly __mockLabel = 'S3Client';
  send = jest.fn().mockResolvedValue({});
  destroy = jest.fn();
}

jest.mock('@nestjs/schedule', () => ({
  ScheduleModule: {
    forRoot: jest.fn().mockReturnValue({
      module: mockCtor('ScheduleModuleStub'),
      providers: [],
    }),
  },
  CronExpression: {
    EVERY_10_SECONDS: '*/10 * * * * *',
    EVERY_MINUTE: '* * * * *',
    EVERY_10_MINUTES: '*/10 * * * *',
  },
  Cron: () => jest.fn(),
  Interval: () => jest.fn(),
  Timeout: () => jest.fn(),
}));

jest.mock('cache-manager-redis-yet', () => ({
  redisStore: jest.fn().mockImplementation(() => createMemoryRedisStore()),
}));

jest.mock('ioredis', () => ({
  __esModule: true,
  default: MockRedis,
  Redis: MockRedis,
  // ThrottlerStorageRedisService does `instanceof Cluster` after Redis check —
  // undefined RHS throws under --experimental-vm-modules.
  Cluster: MockRedis,
}));

jest.mock('@aws-sdk/client-s3', () => ({
  S3Client: MockS3Client,
  PutObjectCommand: mockCtor('PutObjectCommand'),
  GetObjectCommand: mockCtor('GetObjectCommand'),
  DeleteObjectCommand: mockCtor('DeleteObjectCommand'),
}));

beforeEach(() => {
  promClient.register.clear();
});
