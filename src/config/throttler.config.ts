import type { ConfigService } from '@nestjs/config';
import { seconds, type ThrottlerOptions } from '@nestjs/throttler';
import { TenantContextService } from '../common/services/tenant-context.service';

export function createThrottlers(configService: ConfigService): ThrottlerOptions[] {
  const getThrottleValue = (key: string, defaultValue: number): number => {
    const parsed = Number.parseInt(String(configService.get<number | string>(key)), 10);
    return Number.isFinite(parsed) && parsed >= 1 ? parsed : defaultValue;
  };
  const hasTrustedClientIp = Boolean(configService.get<string>('BFF_SHARED_SECRET'));

  return [
    // `@Throttle({ default })` on a route only works because a throttler with this name exists.
    { name: 'default', ttl: seconds(60), limit: 300 },
    {
      // Caps password spraying across many accounts from one address. Without a trusted client
      // IP every visitor shares the web server's address, so the cap has to be loose.
      name: 'ip',
      ttl: seconds(60),
      limit: hasTrustedClientIp ? 100 : 600,
      getTracker: (req) => String(req.ip),
      skipIf: () => TenantContextService.getCurrentUserIdOrNull() !== null,
    },
    {
      name: 'short',
      ttl: seconds(getThrottleValue('THROTTLE_SHORT_TTL_SECONDS', 1)),
      limit: getThrottleValue('THROTTLE_SHORT_LIMIT', 3),
    },
    {
      name: 'medium',
      ttl: seconds(getThrottleValue('THROTTLE_MEDIUM_TTL_SECONDS', 10)),
      limit: getThrottleValue('THROTTLE_MEDIUM_LIMIT', 20),
    },
    {
      name: 'long',
      ttl: seconds(getThrottleValue('THROTTLE_LONG_TTL_SECONDS', 60)),
      limit: getThrottleValue('THROTTLE_LONG_LIMIT', 100),
    },
  ];
}
