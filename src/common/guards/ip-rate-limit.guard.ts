import { CanActivate, ExecutionContext, HttpException, HttpStatus, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import type { Request, Response } from 'express';
import { CacheUtilsService } from '../cache/cache-utils.service';
import { SKIP_IP_RATE_LIMIT_KEY } from '../decorators/skip-ip-rate-limit.decorator';
import { TenantContextService } from '../services/tenant-context.service';
import { getClientIp } from '../utils/client-ip.util';

interface IpRateLimitInfo {
  firstRequest: number;
  blocked: boolean;
  blockedUntil?: number;
}

/**
 * Global request limit in a fixed window: signed-in traffic is counted per user,
 * anonymous traffic per client IP, so one busy office never throttles itself.
 */
@Injectable()
export class IpRateLimitGuard implements CanActivate {
  private readonly logger = new Logger(IpRateLimitGuard.name);
  private readonly softLimit: number;
  private readonly hardLimit: number;
  private readonly windowMs: number;
  private readonly blockDurationMs: number;
  private readonly trustProxyHeaders: boolean;
  private readonly platformJwt = new JwtService({});

  constructor(
    private readonly cacheService: CacheUtilsService,
    private readonly configService: ConfigService,
    private readonly reflector: Reflector,
  ) {
    this.softLimit = this.configService.get<number>('RATE_LIMIT_SOFT') || 600;
    this.hardLimit = this.configService.get<number>('RATE_LIMIT_HARD') || 1200;
    this.windowMs = (this.configService.get<number>('RATE_LIMIT_WINDOW_SECONDS') || 60) * 1000;
    this.blockDurationMs = (this.configService.get<number>('RATE_LIMIT_BLOCK_SECONDS') || 60) * 1000;
    this.trustProxyHeaders = this.configService.get<string>('TRUST_PROXY') === 'true';
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const skip = this.reflector.getAllAndOverride<boolean>(SKIP_IP_RATE_LIMIT_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (skip) return true;

    const isEnabled = this.configService.get<string>('RATE_LIMIT_ENABLED') !== 'false';
    if (!isEnabled) {
      if (this.configService.get<string>('NODE_ENV') === 'production') {
        this.logger.warn('Security Alert: Attempt to disable rate limiting in production denied. Limits enforced.');
      } else {
        return true;
      }
    }

    const request = context.switchToHttp().getRequest<Request>();
    const response = context.switchToHttp().getResponse<Response>();
    const key = this.resolveRateLimitKey(request);
    const blockedKey = `${key}:blocked`;
    const blockedInfo = await this.cacheService.get<IpRateLimitInfo>(blockedKey);
    const now = Date.now();

    if (blockedInfo?.blocked && blockedInfo.blockedUntil && blockedInfo.blockedUntil > now) {
      const remainingSecs = Math.ceil((blockedInfo.blockedUntil - now) / 1000);
      response?.setHeader?.('Retry-After', String(remainingSecs));
      throw new HttpException(
        { code: 'common.too_many_requests_blocked', args: { seconds: remainingSecs } },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    const count = await this.cacheService.increment(key, this.windowMs);

    if (count > this.hardLimit) {
      await this.cacheService.set(
        blockedKey,
        { firstRequest: now, blocked: true, blockedUntil: now + this.blockDurationMs },
        this.blockDurationMs,
      );
      this.logger.warn(`Identifier ${key} blocked for exceeding rate limit (${count} requests)`);
      const remainingSecs = Math.ceil(this.blockDurationMs / 1000);
      response?.setHeader?.('Retry-After', String(remainingSecs));
      throw new HttpException(
        { code: 'common.too_many_requests_blocked', args: { seconds: remainingSecs } },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    if (count > this.softLimit) {
      response?.setHeader?.('Retry-After', String(Math.ceil(this.windowMs / 1000)));
      throw new HttpException({ code: 'common.too_many_requests' }, HttpStatus.TOO_MANY_REQUESTS);
    }

    return true;
  }

  private resolveRateLimitKey(request: Request): string {
    const userId = this.resolveVerifiedUserId(request);
    if (userId) return `ip_rate:user:${userId}`;

    const ip = getClientIp(request, this.trustProxyHeaders, (message) => this.logger.warn(message));
    if (ip) return `ip_rate:${ip}`;

    this.logger.warn('Rate limiting: cannot determine IP or user identity; rejecting request');
    throw new HttpException({ code: 'common.too_many_requests' }, HttpStatus.TOO_MANY_REQUESTS);
  }

  /**
   * This guard runs before the authentication guards, so the identity comes from a
   * signature-checked token: TenantMiddleware has verified studio tokens, platform tokens
   * are verified here. An unverified token never selects a bucket.
   */
  private resolveVerifiedUserId(request: Request): string | undefined {
    const tenantUserId = TenantContextService.getCurrentUserIdOrNull();
    if (tenantUserId) return tenantUserId;

    const authenticated = (request as Request & { user?: { id?: string } }).user;
    if (authenticated?.id) return authenticated.id;

    return this.resolvePlatformUserId(request);
  }

  private resolvePlatformUserId(request: Request): string | undefined {
    const authorization = request.headers?.authorization;
    const secret = this.configService.get<string>('PLATFORM_JWT_SECRET');
    if (!secret || !authorization?.startsWith('Bearer ')) return undefined;
    try {
      const payload = this.platformJwt.verify<{ sub?: string }>(authorization.slice('Bearer '.length), {
        secret,
        audience: 'platform',
      });
      return payload.sub ? `platform:${payload.sub}` : undefined;
    } catch {
      return undefined;
    }
  }
}
