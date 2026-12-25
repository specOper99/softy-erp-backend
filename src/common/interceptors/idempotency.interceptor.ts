/**
 * Idempotency Interceptor
 *
 * Prevents duplicate processing of financial operations by tracking idempotency keys.
 * This is critical for operations like transaction creation where retries could
 * cause duplicate financial records.
 *
 * How it works:
 * 1. Client sends request with `X-Idempotency-Key` header
 * 2. Interceptor checks if key was processed before
 * 3. If processed: returns cached response
 * 4. If another request with the key is still running: 409
 * 5. If new: processes request, caches response, returns it
 *
 * @example
 * ```typescript
 * // In controller:
 * @Post()
 * @UseInterceptors(IdempotencyInterceptor)
 * @Idempotent({ ttl: 86400 }) // Cache for 24 hours
 * create(@Body() dto: CreateTransactionDto) { ... }
 *
 * // Client request:
 * POST /transactions
 * X-Idempotency-Key: unique-client-generated-key-123
 * ```
 */
import {
  CallHandler,
  ConflictException,
  ExecutionContext,
  Injectable,
  Logger,
  NestInterceptor,
  SetMetadata,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Request } from 'express';
import { Observable, of, throwError } from 'rxjs';
import { catchError, tap } from 'rxjs/operators';
import { CacheUtilsService } from '../cache/cache-utils.service';
import { TenantContextService } from '../services/tenant-context.service';
import { toErrorMessage } from '../utils/error.util';

/** Metadata key for idempotency configuration */
export const IDEMPOTENT_KEY = 'idempotent';

/** Header name for idempotency key */
export const IDEMPOTENCY_HEADER = 'x-idempotency-key';

/** Default TTL for idempotency cache (24 hours) */
const DEFAULT_IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;

/** Frees the key if the process dies while it handles the request. */
const CLAIM_TTL_MS = 60_000;

/** Maximum length for idempotency key */
const MAX_IDEMPOTENCY_KEY_LENGTH = 256;

/** Minimum length for idempotency key */
const MIN_IDEMPOTENCY_KEY_LENGTH = 16;

/**
 * Configuration for idempotent operations
 */
export interface IdempotentConfig {
  /** Time-to-live for cached response in milliseconds (default: 24 hours) */
  ttl?: number;
  /** Whether idempotency key is required (default: false - optional) */
  required?: boolean;
  /** Custom cache key prefix */
  keyPrefix?: string;
}

/**
 * Decorator to mark a route as idempotent
 */
export const Idempotent = (config?: IdempotentConfig) => SetMetadata(IDEMPOTENT_KEY, config ?? {});

/**
 * Structure of cached idempotency response
 */
interface CachedResponse {
  /** HTTP status code */
  status: number;
  /** Response body */
  body: unknown;
  /** Timestamp when response was cached */
  cachedAt: number;
}

@Injectable()
export class IdempotencyInterceptor implements NestInterceptor {
  private readonly logger = new Logger(IdempotencyInterceptor.name);

  constructor(
    private readonly reflector: Reflector,
    private readonly cacheUtils: CacheUtilsService,
  ) {}

  async intercept(context: ExecutionContext, next: CallHandler): Promise<Observable<unknown>> {
    const config = this.reflector.get<IdempotentConfig>(IDEMPOTENT_KEY, context.getHandler());

    // No idempotency config = standard processing
    if (!config) {
      return next.handle();
    }

    const request = context.switchToHttp().getRequest<Request>();
    const idempotencyKey = this.extractIdempotencyKey(request);

    // No key provided
    if (!idempotencyKey) {
      if (config.required) {
        throw new ConflictException({
          code: 'IDEMPOTENCY_KEY_REQUIRED',
          message: `${IDEMPOTENCY_HEADER} header is required for this operation`,
        });
      }
      // Key not required and not provided - proceed normally
      return next.handle();
    }

    // Validate key format
    this.validateIdempotencyKey(idempotencyKey);

    const cacheKey = this.buildCacheKey(idempotencyKey, config);
    const ttl = config.ttl || DEFAULT_IDEMPOTENCY_TTL_MS;

    const cached = await this.cacheUtils.get<CachedResponse>(cacheKey);
    if (cached) return this.replay(cached, idempotencyKey);

    // Counting is atomic in the store, so of requests that arrive together exactly one gets 1.
    const claimKey = `${cacheKey}:claim`;
    const claimed = (await this.cacheUtils.increment(claimKey, CLAIM_TTL_MS)) === 1;

    // The first request may have finished between the two calls above.
    const finished = await this.cacheUtils.get<CachedResponse>(cacheKey);
    if (finished) {
      if (claimed) await this.cacheUtils.del(claimKey);
      return this.replay(finished, idempotencyKey);
    }
    if (!claimed) throw new ConflictException('operations.request_processing');

    // Process the request. Cache writes run after the response is emitted —
    // we deliberately fire-and-forget the cache mutation so it cannot block
    // or fail the user-visible request, but we explicitly catch its promise
    // to avoid UnhandledPromiseRejection.
    return next.handle().pipe(
      tap((response) => {
        const cachedResponse: CachedResponse = {
          status: 200,
          body: response,
          cachedAt: Date.now(),
        };
        // The claim goes last, so there is no moment at which a duplicate finds neither.
        this.cacheUtils
          .set(cacheKey, cachedResponse, ttl)
          .then(() => this.cacheUtils.del(claimKey))
          .catch((err: unknown) => this.logger.warn(`Failed to cache idempotent response: ${toErrorMessage(err)}`));
      }),
      catchError((error: unknown) => {
        this.cacheUtils
          .del(claimKey)
          .catch((err: unknown) => this.logger.warn(`Failed to clear idempotency claim: ${toErrorMessage(err)}`));
        return throwError(() => error);
      }),
    );
  }

  private replay(cached: CachedResponse, idempotencyKey: string): Observable<unknown> {
    this.logger.debug(`Returning cached response for idempotency key: ${idempotencyKey}`);
    return of(cached.body);
  }

  private extractIdempotencyKey(request: Request): string | null {
    const key = request.headers[IDEMPOTENCY_HEADER];
    if (Array.isArray(key)) {
      return key[0] || null;
    }
    return key || null;
  }

  private validateIdempotencyKey(key: string): void {
    if (key.length < MIN_IDEMPOTENCY_KEY_LENGTH) {
      throw new ConflictException({
        code: 'IDEMPOTENCY_KEY_TOO_SHORT',
        message: `Idempotency key must be at least ${MIN_IDEMPOTENCY_KEY_LENGTH} characters`,
      });
    }

    if (key.length > MAX_IDEMPOTENCY_KEY_LENGTH) {
      throw new ConflictException({
        code: 'IDEMPOTENCY_KEY_TOO_LONG',
        message: `Idempotency key must not exceed ${MAX_IDEMPOTENCY_KEY_LENGTH} characters`,
      });
    }

    // Only allow alphanumeric, hyphens, and underscores
    if (!/^[a-zA-Z0-9_-]+$/.test(key)) {
      throw new ConflictException({
        code: 'IDEMPOTENCY_KEY_INVALID_FORMAT',
        message: 'Idempotency key must only contain alphanumeric characters, hyphens, and underscores',
      });
    }
  }

  private buildCacheKey(idempotencyKey: string, config: IdempotentConfig): string {
    const tenantId = TenantContextService.getTenantIdOrThrow();
    const prefix = config.keyPrefix || 'idempotency';
    return `${prefix}:${tenantId}:${idempotencyKey}`;
  }
}
