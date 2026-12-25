import { Injectable } from '@nestjs/common';
import { HealthIndicatorResult, HealthIndicatorService } from '@nestjs/terminus';
import { DatabaseResilienceService } from '../../../../common/resilience/database-resilience.service';

@Injectable()
export class CircuitBreakerHealthIndicator {
  constructor(
    private readonly dbResilience: DatabaseResilienceService,
    private readonly healthIndicatorService: HealthIndicatorService,
  ) {}

  isHealthy(key: string): HealthIndicatorResult {
    const check = this.healthIndicatorService.check(key);
    const state = this.dbResilience.getState();
    const isHealthy = this.dbResilience.isHealthy();
    const stats = this.dbResilience.getStats();

    const details = {
      state,
      failures: stats.failures,
      successes: stats.successes,
      rejects: stats.rejects,
      fallbacks: stats.fallbacks,
    };

    if (isHealthy) {
      return check.up(details);
    }

    return check.down(details);
  }
}
