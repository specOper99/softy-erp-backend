import { randomUUID } from 'node:crypto';
import type { DataSource } from 'typeorm';
import { TenantAwareRepository } from '../../src/common/repositories/tenant-aware.repository';
import { TenantContextService } from '../../src/common/services/tenant-context.service';
import { ProcessingType } from '../../src/modules/bookings/domain/entities/processing-type.entity';
import { EmailTemplate } from '../../src/modules/mail/domain/entities';
import { Task } from '../../src/modules/tasks/domain/entities/task.entity';
import { TimeEntry } from '../../src/modules/tasks/domain/entities/time-entry.entity';
import { User } from '../../src/modules/users/domain/entities/user.entity';
import { Role } from '../../src/modules/users/domain/enums/role.enum';
import { createTestDataSource } from '../utils/create-test-datasource';
import { seedBooking } from '../utils/finance-harness';
import { resetDatabase } from '../utils/reset-database';

describe('Tenant repository boundaries (real rows)', () => {
  const owner = randomUUID();
  const intruder = randomUUID();
  const ids: Record<string, string> = {};
  let dataSource: DataSource;

  beforeAll(async () => {
    dataSource = await createTestDataSource().initialize();
    await resetDatabase(dataSource, [owner, intruder]);

    const template = await dataSource
      .getRepository(EmailTemplate)
      .save({ name: 'Welcome', subject: 'Hello', content: 'Text', tenantId: owner });
    const user = await dataSource
      .getRepository(User)
      .save({ email: `${owner}@test.local`, passwordHash: 'x', role: Role.FIELD_STAFF, tenantId: owner });
    const booking = await seedBooking(dataSource, owner);
    const processingType = await dataSource
      .getRepository(ProcessingType)
      .save({ name: 'Editing', packageId: booking.packageId, defaultCommissionAmount: 0, tenantId: owner });
    const task = await dataSource.getRepository(Task).save({
      bookingId: booking.id,
      processingTypeId: processingType.id,
      commissionSnapshot: 0,
      tenantId: owner,
    });
    const timeEntry = await dataSource
      .getRepository(TimeEntry)
      .save({ taskId: task.id, userId: user.id, startTime: new Date(), tenantId: owner });
    Object.assign(ids, { EmailTemplate: template.id, Task: task.id, TimeEntry: timeEntry.id });
  });

  afterAll(async () => {
    await dataSource?.destroy();
  });

  it.each([EmailTemplate, Task, TimeEntry])(
    '%p: another tenant cannot read, change or delete the row',
    async (entity) => {
      const raw = dataSource.getRepository<{ id: string; tenantId: string }>(entity);
      const repository = new TenantAwareRepository(raw);
      const id = ids[entity.name]!;
      const before = await raw.findOneByOrFail({ id });

      await TenantContextService.run(intruder, async () => {
        expect(await repository.findOne({ where: { id } })).toBeNull();
        // A forged tenant id in the filter must not win over the request's tenant.
        expect(await repository.findOne({ where: { id, tenantId: owner } }).catch(() => null)).toBeNull();
        expect(await repository.find()).toEqual([]);
        expect(await repository.count()).toBe(0);
        expect((await repository.update({ id }, { tenantId: intruder })).affected).toBe(0);
        expect((await repository.delete({ id })).affected).toBe(0);
      });

      expect(await raw.findOneByOrFail({ id })).toEqual(before);
      await TenantContextService.run(owner, async () => {
        expect((await repository.findOne({ where: { id } }))?.id).toBe(id);
      });
    },
  );
});
