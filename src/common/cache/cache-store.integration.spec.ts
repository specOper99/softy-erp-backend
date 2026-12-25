import { CacheModule } from '@nestjs/cache-manager';
import { Test, type TestingModule } from '@nestjs/testing';
import { GenericContainer, type StartedTestContainer } from 'testcontainers';
import { CacheUtilsService } from './cache-utils.service';
import { createCacheStore } from './cache.module';

describe('Redis cache store (real Redis)', () => {
  let container: StartedTestContainer;
  let modules: TestingModule[];
  let first: CacheUtilsService;
  let second: CacheUtilsService;

  beforeAll(async () => {
    container = await new GenericContainer('redis:7-alpine').withExposedPorts(6379).start();
    const url = `redis://${container.getHost()}:${container.getMappedPort(6379)}`;
    modules = await Promise.all(
      [1, 2].map(async () =>
        Test.createTestingModule({
          imports: [CacheModule.register({ ttl: 60_000, stores: [await createCacheStore(url)] })],
          providers: [CacheUtilsService],
        }).compile(),
      ),
    );
    [first, second] = modules.map((module) => module.get(CacheUtilsService)) as [CacheUtilsService, CacheUtilsService];
  }, 60_000);

  afterAll(async () => {
    await Promise.all((modules ?? []).map((module) => module.close()));
    await container?.stop();
  });

  it('shares values between API instances', async () => {
    await first.set('blacklist:token', true, 5000);
    await expect(second.get('blacklist:token')).resolves.toBe(true);
    await second.del('blacklist:token');
    await expect(first.get('blacklist:token')).resolves.toBeUndefined();
  });

  it('counts across instances in a window that later hits do not extend', async () => {
    const counts = await Promise.all(
      Array.from({ length: 30 }, (_, index) => (index % 2 ? first : second).increment('hits', 600)),
    );
    expect(Math.max(...counts)).toBe(30);
    await new Promise((resolve) => setTimeout(resolve, 400));
    await expect(first.increment('hits', 600)).resolves.toBe(31);
    await new Promise((resolve) => setTimeout(resolve, 300));
    await expect(first.increment('hits', 600)).resolves.toBe(1);
  });

  it('deletes a counter under the key it was counted with', async () => {
    await first.increment('claim', 5000);
    await second.del('claim');
    await expect(first.increment('claim', 5000)).resolves.toBe(1);
  });

  it('invalidates by pattern for one tenant only', async () => {
    await first.set('availability:t1:p1:d1', 1, 5000);
    await first.set('availability:t2:p1:d1', 2, 5000);
    await expect(second.invalidateByPattern('availability:t1:*')).resolves.toBe(1);
    await expect(first.get('availability:t1:p1:d1')).resolves.toBeUndefined();
    await expect(first.get('availability:t2:p1:d1')).resolves.toBe(2);
  });
});
