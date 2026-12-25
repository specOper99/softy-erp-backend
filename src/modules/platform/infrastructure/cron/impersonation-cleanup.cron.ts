import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { DistributedLockService } from '../../../../common/services/distributed-lock.service';
import { toErrorMessage } from '../../../../common/utils/error.util';
import { ImpersonationService } from '../../application/impersonation.service';

/**
 * Closes sessions past the 4-hour limit. An admin cannot impersonate the same user again
 * while an old session is still marked active.
 */
@Injectable()
export class ImpersonationCleanupCron {
  private readonly logger = new Logger(ImpersonationCleanupCron.name);

  constructor(
    private readonly impersonationService: ImpersonationService,
    private readonly distributedLockService: DistributedLockService,
  ) {}

  @Cron(CronExpression.EVERY_10_MINUTES)
  async closeExpiredSessions(): Promise<void> {
    try {
      await this.distributedLockService.withLock(
        'impersonation-cleanup-cron',
        async () => this.impersonationService.cleanupExpiredSessions(),
        { ttl: 60_000 },
      );
    } catch (error: unknown) {
      this.logger.error(`Failed to close expired impersonation sessions: ${toErrorMessage(error)}`);
    }
  }
}
