import { CACHE_MANAGER, CacheModule } from '@nestjs/cache-manager';
import { Test } from '@nestjs/testing';
import type Redis from 'ioredis';
import { MemoryCacheStore, RedisCacheStore } from './cache-store';
import { CacheUtilsService } from './cache-utils.service';

async function createService(store: MemoryCacheStore | RedisCacheStore): Promise<CacheUtilsService> {
  const module = await Test.createTestingModule({
    imports: [CacheModule.register({ ttl: 60_000, stores: [store] })],
    providers: [CacheUtilsService],
  }).compile();
  expect(module.get(CACHE_MANAGER)).toBeDefined();
  return module.get(CacheUtilsService);
}

describe('application cache store', () => {
  afterEach(() => jest.useRealTimers());

  it('counts parallel hits exactly', async () => {
    const service = await createService(new MemoryCacheStore());
    const counts = await Promise.all(Array.from({ length: 20 }, () => service.increment('hits', 1000)));
    expect(Math.max(...counts)).toBe(20);
  });

  it('keeps a fixed window: later hits do not extend it', async () => {
    jest.useFakeTimers();
    const service = await createService(new MemoryCacheStore());
    await service.increment('hits', 1000);
    jest.advanceTimersByTime(900);
    await expect(service.increment('hits', 1000)).resolves.toBe(2);
    jest.advanceTimersByTime(200);
    await expect(service.increment('hits', 1000)).resolves.toBe(1);
  });

  it('invalidates by pattern without touching other tenants', async () => {
    const service = await createService(new MemoryCacheStore());
    await service.set('availability:t1:p1:2026-01-01', { free: 1 }, 1000);
    await service.set('availability:t2:p1:2026-01-01', { free: 2 }, 1000);
    await expect(service.invalidateByPattern('availability:t1:*')).resolves.toBe(1);
    await expect(service.get('availability:t1:p1:2026-01-01')).resolves.toBeUndefined();
    await expect(service.get('availability:t2:p1:2026-01-01')).resolves.toEqual({ free: 2 });
  });

  it('sends reads, writes and counters to Redis', async () => {
    const data = new Map<string, string>();
    const client = {
      on: jest.fn(),
      get: jest.fn(async (key: string) => data.get(key) ?? null),
      set: jest.fn(async (key: string, value: string) => data.set(key, value)),
      eval: jest.fn().mockResolvedValue(7),
    };
    const service = await createService(new RedisCacheStore(client as unknown as Redis));

    await service.set('blacklist:x', true, 5000);
    expect(client.set).toHaveBeenCalledWith('softy:cache:blacklist:x', expect.any(String), 'PX', 5000);
    await expect(service.get('blacklist:x')).resolves.toBe(true);
    await expect(service.increment('hits', 1000)).resolves.toBe(7);
  });

  it('keeps working from process memory when Redis is down', async () => {
    const down = jest.fn().mockRejectedValue(new Error('ECONNREFUSED'));
    const client = { on: jest.fn(), get: down, set: down, del: down, eval: down, scan: down };
    const service = await createService(new RedisCacheStore(client as unknown as Redis));

    await service.set('mfa:temp', { userId: 'u1' }, 5000);
    await expect(service.get('mfa:temp')).resolves.toEqual({ userId: 'u1' });
    await service.increment('hits', 1000);
    await expect(service.increment('hits', 1000)).resolves.toBe(2);
    await service.del('mfa:temp');
    await expect(service.get('mfa:temp')).resolves.toBeUndefined();
  });
});
