import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger, Optional } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { Queue } from 'bullmq';
import { Counter } from 'prom-client';
import { DataSource } from 'typeorm';
import { PII_FIELD_PATTERNS } from '../../../common/decorators/pii.decorator';
import { getRequestContext } from '../../../common/logger/request-context';
import { RuntimeFailure } from '../../../common/errors/runtime-failure';
import { MetricsFactory } from '../../../common/services/metrics.factory';
import { TenantContextService } from '../../../common/services/tenant-context.service';
import { CursorPaginationHelper } from '../../../common/utils/cursor-pagination.helper';
import { toErrorMessage } from '../../../common/utils/error.util';
import { getTenantTimeZone } from '../../bookings/infrastructure/persistence/booking-schedule.helper';
import { resolveRangeEnd, resolveRangeStart } from '../../finance/domain/helpers/calendar-date.util';
import { AuditLogFilterDto } from '../api/dto/audit-log-filter.dto';
import { CreateAuditLogDto } from '../api/dto/create-audit-log.dto';
import { AuditLogRepository } from '../infrastructure/audit-log.repository';
import { AuditLog } from '../infrastructure/persistence/audit-log.entity';
import { AuditPublisher } from './audit.publisher';

export interface ChainVerificationResult {
  valid: boolean;
  totalChecked: number;
  brokenAt?: string;
  errorMessage?: string;
}

/** In the notes of what a platform operator did while signed in as a studio user. */
const SUPPORT_SESSION_NOTE = 'Support session';

export type AuditLogView = AuditLog & {
  /** Full name, or email without a profile. Null when the system did it or the user is gone. */
  userName: string | null;
  bySupport: boolean;
};

@Injectable()
export class AuditService implements AuditPublisher {
  private readonly logger = new Logger(AuditService.name);
  private readonly auditWriteFailureCounter: Counter<'tenant_id' | 'stage'>;

  constructor(
    private readonly auditRepository: AuditLogRepository,
    private readonly metricsFactory: MetricsFactory,
    @InjectDataSource() private readonly dataSource: DataSource,
    @Optional() @InjectQueue('audit-queue') private readonly auditQueue?: Queue,
  ) {
    // Best-effort policy: never fail request, but emit a counter for alerting.
    this.auditWriteFailureCounter = this.metricsFactory.getOrCreateCounter({
      name: 'audit_write_failures_total',
      help: 'Total audit log write failures (queue or sync fallback)',
      labelNames: ['tenant_id', 'stage'],
    });
  }

  async log(
    data: CreateAuditLogDto,
    // Removed EntityManager as it is not used in async processing
  ): Promise<void> {
    const tenantId = TenantContextService.getTenantIdOrThrow();
    const request = getRequestContext();
    const sanitizedData = {
      ...data,
      // Jobs have neither, so an entry without a user was made by the system.
      userId: data.userId ?? TenantContextService.getCurrentUserIdOrNull() ?? undefined,
      ipAddress: data.ipAddress ?? request?.ip,
      notes: request?.impersonationSessionId
        ? [data.notes, `${SUPPORT_SESSION_NOTE} ${request.impersonationSessionId}`].filter(Boolean).join(' | ')
        : data.notes,
      oldValues: this.sanitize(data.oldValues) as Record<string, unknown> | null | undefined,
      newValues: this.sanitize(data.newValues) as Record<string, unknown> | null | undefined,
      tenantId, // Pass tenantId explicitly as context won't exist in worker
    };

    try {
      // Primary path: Async queue processing for performance
      if (!this.auditQueue) {
        throw new RuntimeFailure('Audit queue not available');
      }
      await this.auditQueue.add('log', sanitizedData, {
        attempts: 3,
        backoff: { type: 'exponential', delay: 1000 },
        removeOnComplete: true,
      });
    } catch (queueError) {
      this.auditWriteFailureCounter.inc({ tenant_id: tenantId, stage: 'queue' });
      // Fallback: Synchronous write if queue is unavailable
      this.logger.warn(`Audit queue unavailable, falling back to synchronous write: ${toErrorMessage(queueError)}`);

      try {
        // Synchronous fallback: must maintain hash chain integrity.
        // Uses the same advisory lock as the queue processor to prevent races.
        await this.dataSource.transaction(async (manager) => {
          await manager.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [tenantId]);

          const lastLog = await manager.findOne(AuditLog, {
            where: { tenantId },
            order: { sequenceNumber: 'DESC' },
            select: ['hash', 'sequenceNumber'],
          });

          const entry = manager.create(AuditLog, {
            ...sanitizedData,
            previousHash: lastLog?.hash ?? undefined,
            sequenceNumber: (lastLog?.sequenceNumber ?? 0) + 1,
          });
          entry.createdAt = new Date();
          entry.hash = entry.calculateHash();

          await manager.save(AuditLog, entry);
        });
        this.logger.debug('Audit log saved synchronously as fallback');
      } catch (dbError) {
        this.auditWriteFailureCounter.inc({ tenant_id: tenantId, stage: 'sync' });
        // Log error but don't throw to avoid breaking main flow
        this.logger.error(`Failed to save audit log (both queue and sync): ${toErrorMessage(dbError)}`, {
          auditData: sanitizedData,
        });
      }
    }
  }

  async verifyChainIntegrity(tenantId: string, limit = 1000): Promise<ChainVerificationResult> {
    const MAX_LIMIT = 1000;
    const effectiveLimit = Number.isFinite(limit) ? Math.min(MAX_LIMIT, Math.max(1, Math.trunc(limit))) : 1000;
    // Exclude DLQ entries (sequenceNumber IS NULL) — they are not part of the integrity chain.
    const logs = await this.auditRepository
      .createQueryBuilder('audit')
      .where('audit.tenantId = :tenantId', { tenantId })
      .andWhere('audit.sequenceNumber IS NOT NULL')
      .orderBy('audit.sequenceNumber', 'ASC')
      .take(effectiveLimit)
      .getMany();

    if (logs.length === 0) {
      return { valid: true, totalChecked: 0 };
    }

    let previousHash: string | null = null;

    for (const log of logs) {
      if (log.previousHash !== previousHash) {
        return {
          valid: false,
          totalChecked: logs.indexOf(log) + 1,
          brokenAt: log.id,
          errorMessage: `Chain broken at log ${log.id}: expected previousHash ${previousHash}, got ${log.previousHash}`,
        };
      }

      if (!log.verifyHash()) {
        return {
          valid: false,
          totalChecked: logs.indexOf(log) + 1,
          brokenAt: log.id,
          errorMessage: `Hash mismatch at log ${log.id}: computed hash does not match stored hash`,
        };
      }

      previousHash = log.hash;
    }

    return { valid: true, totalChecked: logs.length };
  }

  async findAllCursor(query: AuditLogFilterDto): Promise<{ data: AuditLogView[]; nextCursor: string | null }> {
    const queryBuilder = this.auditRepository.createQueryBuilder('audit');
    const timeZone =
      query.startDate || query.endDate
        ? await getTenantTimeZone(this.dataSource.manager, TenantContextService.getTenantIdOrThrow())
        : 'UTC';

    const page = await CursorPaginationHelper.paginate(queryBuilder, {
      cursor: query.cursor,
      limit: query.limit,
      alias: 'audit',
      filters: (qb) => {
        if (query.entityName) {
          qb.andWhere('audit.entityName = :entityName', {
            entityName: query.entityName,
          });
        }

        if (query.action) {
          qb.andWhere('audit.action = :action', { action: query.action });
        }

        if (query.userId) {
          qb.andWhere('audit.userId = :userId', { userId: query.userId });
        }

        if (query.startDate) {
          qb.andWhere('audit.createdAt >= :startDate', {
            startDate: resolveRangeStart(query.startDate, timeZone),
          });
        }

        if (query.endDate) {
          qb.andWhere('audit.createdAt < :endDate', {
            endDate: resolveRangeEnd(query.endDate, timeZone),
          });
        }
      },
    });
    return { ...page, data: await this.withUserNames(page.data) };
  }

  async findOne(id: string): Promise<AuditLogView | null> {
    const tenantId = TenantContextService.getTenantIdOrThrow();
    const log = await this.auditRepository.findOne({
      where: { id, tenantId },
    });
    return log ? (await this.withUserNames([log]))[0]! : null;
  }

  private async withUserNames(logs: AuditLog[]): Promise<AuditLogView[]> {
    const userIds = [...new Set(logs.map((log) => log.userId).filter(Boolean))];
    const users: Array<{ id: string; name: string }> =
      userIds.length === 0
        ? []
        : await this.dataSource.manager.query(
            `SELECT u.id, COALESCE(NULLIF(TRIM(CONCAT_WS(' ', p.first_name, p.last_name)), ''), u.email) AS name
             FROM users u
             LEFT JOIN profiles p ON p.user_id = u.id AND p.tenant_id = u.tenant_id AND p.deleted_at IS NULL
             WHERE u.tenant_id = $1 AND u.id::text = ANY($2)`,
            [TenantContextService.getTenantIdOrThrow(), userIds],
          );
    const names = new Map(users.map((user) => [user.id, user.name]));
    return logs.map((log) =>
      Object.assign(log, {
        userName: names.get(log.userId) ?? null,
        bySupport: log.notes?.includes(SUPPORT_SESSION_NOTE) ?? false,
      }),
    );
  }

  private sanitize(data: unknown): unknown {
    if (!data) return data;
    if (typeof data !== 'object') return data;
    // Spreading a Date below would leave nothing of it.
    if (data instanceof Date) return data.toISOString();

    if (Array.isArray(data)) {
      return data.map((item) => this.sanitize(item));
    }

    const sanitized: Record<string, unknown> = { ...data };
    for (const key of Object.keys(sanitized)) {
      const lowerKey = key.toLowerCase().replace(/[^a-z]/g, '');
      const isSensitive = PII_FIELD_PATTERNS.some(
        (pattern) => pattern === lowerKey || lowerKey.includes(pattern.replaceAll('_', '')),
      );

      if (isSensitive) {
        sanitized[key] = '***MASKED***';
      } else {
        sanitized[key] = this.sanitize(sanitized[key]);
      }
    }
    return sanitized;
  }
}
