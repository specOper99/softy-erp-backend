import { SchedulerRegistry, ScheduleModule } from '@nestjs/schedule';
import { Test } from '@nestjs/testing';
import { DistributedLockService } from '../../../../common/services/distributed-lock.service';
import { ImpersonationService } from '../../application/impersonation.service';
import { ImpersonationCleanupCron } from './impersonation-cleanup.cron';

describe('ImpersonationCleanupCron', () => {
  const cleanupExpiredSessions = jest.fn();

  const createModule = async () =>
    Test.createTestingModule({
      imports: [ScheduleModule.forRoot()],
      providers: [
        ImpersonationCleanupCron,
        { provide: ImpersonationService, useValue: { cleanupExpiredSessions } },
        {
          provide: DistributedLockService,
          useValue: { withLock: async (_key: string, run: () => Promise<unknown>) => run() },
        },
      ],
    }).compile();

  it('is scheduled and closes expired sessions', async () => {
    const module = await createModule();
    await module.init();
    expect(module.get(SchedulerRegistry).getCronJobs().size).toBe(1);

    await module.get(ImpersonationCleanupCron).closeExpiredSessions();
    expect(cleanupExpiredSessions).toHaveBeenCalledTimes(1);
    await module.close();
  });

  it('does not throw when the database is unavailable', async () => {
    const module = await createModule();
    cleanupExpiredSessions.mockRejectedValueOnce(new Error('db down'));
    await expect(module.get(ImpersonationCleanupCron).closeExpiredSessions()).resolves.toBeUndefined();
  });
});
