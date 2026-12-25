import { CACHE_MANAGER } from '@nestjs/cache-manager';
import { Inject, Injectable } from '@nestjs/common';
import type { Cache } from 'cache-manager';
import { type AppCacheStore, MemoryCacheStore } from './cache-store';

function findAppStore(cacheManager: Cache): AppCacheStore | undefined {
  // cache-manager 7 wraps each configured store in a Keyv instance.
  const store = (cacheManager.stores as Array<{ store?: unknown }> | undefined)?.[0]?.store as
    | Partial<AppCacheStore>
    | undefined;
  return typeof store?.increment === 'function' && typeof store.deleteByPattern === 'function'
    ? (store as AppCacheStore)
    : undefined;
}

@Injectable()
export class CacheUtilsService {
  private readonly store: AppCacheStore;

  constructor(@Inject(CACHE_MANAGER) private readonly cacheManager: Cache) {
    this.store = findAppStore(cacheManager) ?? new MemoryCacheStore();
  }

  async set<T>(key: string, value: T, ttlMs: number): Promise<void> {
    await this.cacheManager.set(key, value, ttlMs);
  }

  async get<T>(key: string): Promise<T | undefined> {
    return this.cacheManager.get<T>(key);
  }

  async del(key: string): Promise<void> {
    await this.cacheManager.del(key);
  }

  /** Fixed-window counter: atomic in Redis, single-threaded in memory. */
  async increment(key: string, ttlMs: number): Promise<number> {
    return this.store.increment(key, ttlMs);
  }

  async invalidateByPattern(pattern: string): Promise<number> {
    return this.store.deleteByPattern(pattern);
  }

  async invalidateTenantCache(tenantId: string): Promise<number> {
    return this.invalidateByPattern(`*:${tenantId}:*`);
  }
}
