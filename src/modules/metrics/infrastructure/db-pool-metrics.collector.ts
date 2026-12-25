import { Injectable, Logger, Optional } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { DataSource } from 'typeorm';
import { toErrorMessage } from '../../../common/utils/error.util';
import { MetricsService } from '../application/metrics.service';

type PgPoolLike = {
  waitingCount?: number;
  totalCount?: number;
  idleCount?: number;
};

/**
 * Exports Node `pg` pool stats for POOL_SIZING alerts (WP-7.1.c).
 * Reads TypeORM's underlying pool when available — no-op if shape unknown.
 */
@Injectable()
export class DbPoolMetricsCollector {
  private readonly logger = new Logger(DbPoolMetricsCollector.name);

  constructor(
    private readonly dataSource: DataSource,
    @Optional() private readonly metricsService?: MetricsService,
  ) {}

  @Cron(CronExpression.EVERY_30_SECONDS)
  refresh(): void {
    if (!this.metricsService) {
      return;
    }

    const pool = this.resolvePool();
    if (!pool) {
      return;
    }

    try {
      this.metricsService.setDbPoolStats(
        Number(pool.waitingCount ?? 0),
        Number(pool.totalCount ?? 0),
        Number(pool.idleCount ?? 0),
      );
    } catch (error: unknown) {
      this.logger.debug(`db-pool metrics refresh skipped: ${toErrorMessage(error)}`);
    }
  }

  private resolvePool(): PgPoolLike | null {
    const driver = this.dataSource.driver as {
      master?: { pool?: PgPoolLike };
      pool?: PgPoolLike;
    };
    return driver.master?.pool ?? driver.pool ?? null;
  }
}
