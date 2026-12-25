import { Logger } from '@nestjs/common';
import type Redis from 'ioredis';
import { toErrorMessage } from '../utils/error.util';

/**
 * Keyv store adapter surface plus the two operations the generic cache API cannot
 * express safely: an atomic fixed-window counter and pattern invalidation.
 */
export interface AppCacheStore {
  get(key: string): Promise<string | undefined>;
  set(key: string, value: string, ttlMs?: number): Promise<boolean>;
  delete(key: string): Promise<boolean>;
  clear(): Promise<void>;
  /** Counts a hit. The window starts at the first hit and later hits never extend it. */
  increment(key: string, ttlMs: number): Promise<number>;
  deleteByPattern(pattern: string): Promise<number>;
}

const MEMORY_SWEEP_INTERVAL_MS = 60_000;

interface MemoryEntry {
  value: string | number;
  expiresAt: number;
}

function globToRegExp(pattern: string): RegExp {
  const escaped = pattern.replaceAll(/[.+?^${}()|[\]\\]/g, String.raw`\$&`).replaceAll('*', '.*');
  return new RegExp(`^${escaped}$`, 's');
}

/** Single-process store used when REDIS_URL is not configured, and as the counter fallback. */
export class MemoryCacheStore implements AppCacheStore {
  private readonly entries = new Map<string, MemoryEntry>();
  private nextSweepAt = 0;

  async get(key: string): Promise<string | undefined> {
    const value = this.read(key)?.value;
    return value === undefined ? undefined : String(value);
  }

  async set(key: string, value: string, ttlMs?: number): Promise<boolean> {
    this.write(key, { value, expiresAt: ttlMs ? Date.now() + ttlMs : Number.POSITIVE_INFINITY });
    return true;
  }

  async delete(key: string): Promise<boolean> {
    return this.entries.delete(key);
  }

  async clear(): Promise<void> {
    this.entries.clear();
  }

  async increment(key: string, ttlMs: number): Promise<number> {
    const current = this.read(key);
    const next = Number(current?.value ?? 0) + 1;
    this.write(key, { value: next, expiresAt: current?.expiresAt ?? Date.now() + ttlMs });
    return next;
  }

  async deleteByPattern(pattern: string): Promise<number> {
    const matcher = globToRegExp(pattern);
    const keys = [...this.entries.keys()].filter((key) => matcher.test(key));
    for (const key of keys) this.entries.delete(key);
    return keys.length;
  }

  private read(key: string): MemoryEntry | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt > Date.now()) return entry;
    this.entries.delete(key);
    return undefined;
  }

  private write(key: string, entry: MemoryEntry): void {
    this.sweep();
    this.entries.set(key, entry);
  }

  private sweep(): void {
    const now = Date.now();
    if (now < this.nextSweepAt) return;
    this.nextSweepAt = now + MEMORY_SWEEP_INTERVAL_MS;
    for (const [key, entry] of this.entries) {
      if (entry.expiresAt <= now) this.entries.delete(key);
    }
  }
}

const KEY_PREFIX = 'softy:cache:';
const SCAN_COUNT = 500;
const WARN_INTERVAL_MS = 30_000;

// INCR and PEXPIRE in one step, so a crash between them cannot leave a counter that never resets.
const INCREMENT_SCRIPT = `
local hits = redis.call('INCR', KEYS[1])
if hits == 1 or redis.call('PTTL', KEYS[1]) < 0 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
end
return hits`;

/**
 * Redis store shared by every API instance.
 *
 * A Redis outage degrades to a per-process store instead of failing the request:
 * no booking or login may break because the cache is down.
 */
export class RedisCacheStore implements AppCacheStore {
  private readonly logger = new Logger(RedisCacheStore.name);
  private readonly fallback = new MemoryCacheStore();
  private nextWarnAt = 0;

  constructor(private readonly client: Redis) {
    this.client.on('error', (error: unknown) => this.warn('connection', error));
  }

  async get(key: string): Promise<string | undefined> {
    return this.attempt(
      'get',
      async () => (await this.client.get(KEY_PREFIX + key)) ?? undefined,
      () => this.fallback.get(key),
    );
  }

  async set(key: string, value: string, ttlMs?: number): Promise<boolean> {
    return this.attempt(
      'set',
      async () => {
        if (ttlMs) await this.client.set(KEY_PREFIX + key, value, 'PX', Math.ceil(ttlMs));
        else await this.client.set(KEY_PREFIX + key, value);
        return true;
      },
      () => this.fallback.set(key, value, ttlMs),
    );
  }

  async delete(key: string): Promise<boolean> {
    const deletedLocally = await this.fallback.delete(key);
    return this.attempt(
      'delete',
      async () => (await this.client.del(KEY_PREFIX + key)) > 0,
      async () => deletedLocally,
    );
  }

  async clear(): Promise<void> {
    await this.deleteByPattern('*');
  }

  async increment(key: string, ttlMs: number): Promise<number> {
    return this.attempt(
      'increment',
      async () => Number(await this.client.eval(INCREMENT_SCRIPT, 1, KEY_PREFIX + key, Math.ceil(ttlMs))),
      () => this.fallback.increment(key, ttlMs),
    );
  }

  async deleteByPattern(pattern: string): Promise<number> {
    const deletedLocally = await this.fallback.deleteByPattern(pattern);
    return this.attempt(
      'deleteByPattern',
      async () => {
        let cursor = '0';
        let deleted = 0;
        do {
          const [next, keys] = await this.client.scan(cursor, 'MATCH', KEY_PREFIX + pattern, 'COUNT', SCAN_COUNT);
          if (keys.length > 0) deleted += await this.client.unlink(...keys);
          cursor = next;
        } while (cursor !== '0');
        return deleted;
      },
      async () => deletedLocally,
    );
  }

  async disconnect(): Promise<void> {
    this.client.disconnect();
  }

  private async attempt<T>(operation: string, run: () => Promise<T>, fallback: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      this.warn(operation, error);
      return fallback();
    }
  }

  private warn(operation: string, error: unknown): void {
    const now = Date.now();
    if (now < this.nextWarnAt) return;
    this.nextWarnAt = now + WARN_INTERVAL_MS;
    this.logger.warn(`Redis cache ${operation} failed; using this process's memory instead: ${toErrorMessage(error)}`);
  }
}
