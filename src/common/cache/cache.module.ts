import { type CacheManagerOptions, CacheModule } from '@nestjs/cache-manager';
import { Global, Logger, Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import Redis from 'ioredis';
import { AvailabilityCacheOwnerService } from './availability-cache-owner.service';
import { type AppCacheStore, MemoryCacheStore, RedisCacheStore } from './cache-store';
import { CacheUtilsService } from './cache-utils.service';

const DEFAULT_TTL_MS = 60 * 1000;
const REDIS_TIMEOUT_MS = 2000;

export async function createCacheStore(redisUrl: string | undefined): Promise<AppCacheStore> {
  const logger = new Logger('AppCacheModule');
  if (!redisUrl) {
    logger.warn(
      'REDIS_URL is not set: cache, account lockouts, rate limits and revoked tokens are kept in this process only. ' +
        'They are lost on restart and not shared between API instances.',
    );
    return new MemoryCacheStore();
  }

  // Fail fast instead of queueing: a request must not hang while Redis is unreachable.
  const client = new Redis(redisUrl, {
    lazyConnect: true,
    enableOfflineQueue: false,
    connectTimeout: REDIS_TIMEOUT_MS,
    commandTimeout: REDIS_TIMEOUT_MS,
    maxRetriesPerRequest: 1,
  });
  const store = new RedisCacheStore(client);
  // The client keeps reconnecting in the background after a failed first attempt.
  await client.connect().catch(() => undefined);
  return store;
}

@Global()
@Module({
  imports: [
    CacheModule.registerAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: async (configService: ConfigService) => ({
        ttl: DEFAULT_TTL_MS,
        // Keyv only calls get, set, delete and clear here; its type also asks for options and events it does not need.
        stores: [
          await createCacheStore(configService.get<string>('REDIS_URL')),
        ] as unknown as CacheManagerOptions['stores'],
      }),
    }),
  ],
  providers: [CacheUtilsService, AvailabilityCacheOwnerService],
  exports: [CacheModule, CacheUtilsService, AvailabilityCacheOwnerService],
})
export class AppCacheModule {}
