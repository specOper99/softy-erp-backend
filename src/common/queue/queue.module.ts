import { BullModule } from '@nestjs/bullmq';
import { Global, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { areBackgroundJobsEnabled } from './background-jobs.runtime';
import { RuntimeFailure } from '../errors/runtime-failure';
import { parseEnvInt } from '../utils/env-int.util';

const backgroundJobsEnabled = areBackgroundJobsEnabled();

/** BullMQ connection from REDIS_URL, e.g. rediss://user:pass@host:6380/2 (TLS, database 2). */
export function parseRedisConnection(redisUrl: string) {
  const url = new URL(redisUrl);
  return {
    host: url.hostname,
    port: parseEnvInt(url.port, 6379),
    password: url.password || undefined,
    username: url.username || undefined,
    db: parseEnvInt(url.pathname.slice(1), 0),
    ...(url.protocol === 'rediss:' ? { tls: {} } : {}),
  };
}

/**
 * Global Queue module for background job processing using BullMQ.
 * Provides Redis-backed queues for async work like email sending and webhook delivery.
 */
@Global()
@Module({
  imports: backgroundJobsEnabled
    ? [
        BullModule.forRootAsync({
          inject: [ConfigService],
          useFactory: (configService: ConfigService) => {
            const redisUrl = configService.get<string>('REDIS_URL');
            if (!redisUrl) {
              throw new RuntimeFailure(
                'REDIS_URL is required when ENABLE_BACKGROUND_JOBS is not false. Set ENABLE_BACKGROUND_JOBS=false to boot without queues.',
              );
            }

            return { connection: parseRedisConnection(redisUrl) };
          },
        }),
      ]
    : [],
  exports: backgroundJobsEnabled ? [BullModule] : [],
})
export class QueueModule {}
