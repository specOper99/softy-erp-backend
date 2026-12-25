import { ExecutionContext, HttpException, HttpStatus, Injectable, Logger } from '@nestjs/common';
import { ThrottlerGuard, type ThrottlerLimitDetail, type ThrottlerRequest } from '@nestjs/throttler';
import type { Response } from 'express';
import { createHash } from 'node:crypto';
import { TenantContextService } from '../services/tenant-context.service';
import { toErrorMessage } from '../utils/error.util';

// The credential a request is about. Login, reset and resend carry an email; the others a token.
const SUBJECT_FIELDS = ['email', 'tempToken', 'refreshToken', 'token'] as const;

/**
 * Throttles auth routes per (address, account) instead of per address, so colleagues behind
 * one office IP never use up each other's attempts. The `ip` throttler in AppModule caps the
 * total per address.
 */
@Injectable()
export class AuthThrottlerGuard extends ThrottlerGuard {
  private readonly logger = new Logger(AuthThrottlerGuard.name);

  protected override async shouldSkip(_context: ExecutionContext): Promise<boolean> {
    // Env validation rejects this switch outside tests; the second check keeps it that way here.
    return process.env.DISABLE_RATE_LIMITING === 'true' && process.env.NODE_ENV === 'test';
  }

  protected override async getTracker(req: Record<string, unknown>): Promise<string> {
    return `${String(req.ip)}|${this.resolveSubject(req.body)}`;
  }

  protected override async handleRequest(props: ThrottlerRequest): Promise<boolean> {
    try {
      return await super.handleRequest(props);
    } catch (error) {
      if (error instanceof HttpException) throw error;
      // Counter store outage: IpRateLimitGuard and account lockouts still apply.
      this.logger.warn(`Auth throttle unavailable: ${toErrorMessage(error)}`);
      return true;
    }
  }

  protected override async throwThrottlingException(
    context: ExecutionContext,
    detail: ThrottlerLimitDetail,
  ): Promise<void> {
    const seconds = Math.max(1, detail.timeToBlockExpire);
    context.switchToHttp().getResponse<Response>().setHeader('Retry-After', String(seconds));
    throw new HttpException(
      { code: 'common.too_many_requests_blocked', args: { seconds } },
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }

  private resolveSubject(body: unknown): string {
    const userId = TenantContextService.getCurrentUserIdOrNull();
    if (userId) return userId;
    if (typeof body !== 'object' || body === null) return '';
    for (const field of SUBJECT_FIELDS) {
      const value = (body as Record<string, unknown>)[field];
      if (typeof value === 'string' && value.length > 0) {
        return createHash('sha256').update(value.trim().toLowerCase()).digest('hex');
      }
    }
    return '';
  }
}
