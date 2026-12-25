import { randomUUID } from 'node:crypto';
import type { DataSource } from 'typeorm';
import { ConsumerInbox } from '../../src/common/entities/consumer-inbox.entity';
import { OutboxEvent, OutboxStatus } from '../../src/common/entities/outbox-event.entity';
import { ConsumerInboxService } from '../../src/common/services/consumer-inbox.service';
import { OutboxRelayService } from '../../src/common/services/outbox-relay.service';
import { SoftDeleteRetentionService } from '../../src/common/services/soft-delete-retention.service';
import { TenantContextService } from '../../src/common/services/tenant-context.service';
import { Booking } from '../../src/modules/bookings/domain/entities/booking.entity';
import { BookingStatus } from '../../src/modules/bookings/domain/enums/booking-status.enum';
import { ServicePackage } from '../../src/modules/catalog/domain/entities/service-package.entity';
import { Client } from '../../src/modules/clients/domain/entities/client.entity';
import { Transaction } from '../../src/modules/finance/domain/entities/transaction.entity';
import { TransactionType } from '../../src/modules/finance/domain/enums/transaction-type.enum';
import { Profile } from '../../src/modules/hr/domain/entities/profile.entity';
import { IncentivesService } from '../../src/modules/incentives/application/incentives.service';
import { IncentiveLedgerEntry } from '../../src/modules/incentives/domain/entities/incentive-ledger-entry.entity';
import { Incentive } from '../../src/modules/incentives/domain/entities/incentive.entity';
import { NotificationService } from '../../src/modules/notifications/application/notification.service';
import { Notification } from '../../src/modules/notifications/domain/entities/notification.entity';
import { NotificationType } from '../../src/modules/notifications/domain/enums/notification.enum';
import { NotificationRepository } from '../../src/modules/notifications/infrastructure/notification.repository';
import { Tenant } from '../../src/modules/tenants/domain/entities/tenant.entity';
import { User } from '../../src/modules/users/domain/entities/user.entity';
import { Role } from '../../src/modules/users/domain/enums/role.enum';
import { createTestDataSource } from '../utils/create-test-datasource';

const DAY_MS = 24 * 60 * 60 * 1000;
const daysAgo = (days: number): Date => new Date(Date.now() - days * DAY_MS);

describe('Background jobs against a real database', () => {
  let dataSource: DataSource;

  beforeAll(async () => {
    dataSource = createTestDataSource();
    await dataSource.initialize();
  });

  afterAll(async () => {
    await dataSource?.destroy();
  });

  const createTenant = async (): Promise<Tenant> => {
    const slug = `jobs-${randomUUID()}`;
    return dataSource.manager.save(dataSource.manager.create(Tenant, { name: slug, slug }));
  };

  const createUser = async (tenantId: string): Promise<User> =>
    dataSource.manager.save(
      dataSource.manager.create(User, {
        tenantId,
        email: `${randomUUID()}@example.com`,
        passwordHash: 'hash',
        role: Role.ADMIN,
        isActive: true,
      }),
    );

  const createClient = async (tenantId: string, deletedAt: Date | null = null): Promise<Client> =>
    dataSource.manager.save(
      dataSource.manager.create(Client, { tenantId, name: 'Client', email: 'c@example.com', phone: '1', deletedAt }),
    );

  const createBooking = async (client: Client, values: Partial<Booking> = {}): Promise<Booking> => {
    const pkg = await dataSource.manager.save(
      dataSource.manager.create(ServicePackage, { tenantId: client.tenantId, name: 'Package', price: 100 }),
    );
    return dataSource.manager.save(
      dataSource.manager.create(Booking, {
        tenantId: client.tenantId,
        clientId: client.id,
        packageId: pkg.id,
        eventDate: new Date(),
        totalPrice: 100,
        subTotal: 100,
        discountAmount: 0,
        taxRate: 0,
        taxAmount: 0,
        depositPercentage: 0,
        depositAmount: 0,
        amountPaid: 0,
        refundAmount: 0,
        ...values,
      }),
    );
  };

  describe('outbox relay', () => {
    const createRelay = (queue?: unknown, metrics?: unknown): OutboxRelayService =>
      new OutboxRelayService(
        dataSource.getRepository(OutboxEvent),
        dataSource,
        queue as never,
        undefined,
        metrics as never,
      );

    const createEvent = async (values: Partial<OutboxEvent>): Promise<OutboxEvent> =>
      dataSource.manager.save(
        dataSource.manager.create(OutboxEvent, {
          aggregateId: randomUUID(),
          aggregateType: 'Booking',
          type: 'PaymentRecordedEvent',
          tenantId: randomUUID(),
          payload: {},
          ...values,
        }),
      );

    beforeEach(async () => {
      await dataSource.query('DELETE FROM "outbox_events"');
      await dataSource.query('DELETE FROM "consumer_inbox"');
    });

    it('publishes the size and age of the backlog', async () => {
      await createEvent({ status: OutboxStatus.PENDING });
      await dataSource.query(`UPDATE "outbox_events" SET "createdAt" = NOW() - INTERVAL '90 seconds'`);
      const setOutboxPendingStats = jest.fn();

      await createRelay(undefined, { setOutboxPendingStats }).processOutbox();

      expect(setOutboxPendingStats).toHaveBeenCalledTimes(1);
      const [count, age] = setOutboxPendingStats.mock.calls[0];
      expect(count).toBe(1);
      expect(age).toBeGreaterThanOrEqual(90);
      expect(age).toBeLessThan(120);
    });

    it('records a job that used up its attempts as DEAD_LETTER', async () => {
      const event = await createEvent({ status: OutboxStatus.DISPATCHED });
      const job = { id: event.id, name: event.type, failedReason: 'SMTP down', remove: jest.fn() };

      await createRelay({ add: jest.fn(), getFailed: async () => [job] }).processOutbox();

      const stored = await dataSource.manager.findOneByOrFail(OutboxEvent, { id: event.id });
      expect(stored).toMatchObject({ status: OutboxStatus.DEAD_LETTER, error: 'SMTP down' });
      expect(stored.deadLetteredAt).toBeInstanceOf(Date);
      expect(job.remove).toHaveBeenCalled();
    });

    it('purges old delivered events and their inbox rows, and keeps what a replay needs', async () => {
      const delivered = await createEvent({ status: OutboxStatus.DISPATCHED });
      const dead = await createEvent({ status: OutboxStatus.DEAD_LETTER });
      const recent = await createEvent({ status: OutboxStatus.DISPATCHED });
      const inbox = new ConsumerInboxService();
      for (const event of [delivered, dead, recent]) {
        await inbox.tryClaim('test-consumer', event.id, dataSource.manager);
      }
      await dataSource.query(`UPDATE "outbox_events" SET "createdAt" = $1 WHERE "id" <> $2`, [daysAgo(31), recent.id]);
      await dataSource.query(`UPDATE "consumer_inbox" SET "processedAt" = $1 WHERE "eventId" <> $2`, [
        daysAgo(31),
        recent.id,
      ]);

      await createRelay().purgeDelivered();

      const kept = [dead.id, recent.id].sort();
      expect((await dataSource.manager.find(OutboxEvent)).map((event) => event.id).sort()).toEqual(kept);
      expect((await dataSource.manager.find(ConsumerInbox)).map((row) => row.eventId).sort()).toEqual(kept);
    });
  });

  describe('consumer inbox', () => {
    const inbox = new ConsumerInboxService();

    it('lets only one of two concurrent deliveries through', async () => {
      const eventId = randomUUID();
      const effect = jest.fn();
      const deliver = async (): Promise<void> =>
        dataSource.transaction(async (manager) => {
          if (!(await inbox.tryClaim('test-consumer', eventId, manager))) return;
          await new Promise((resolve) => setTimeout(resolve, 50));
          effect();
          await inbox.recordProcessed('test-consumer', eventId, manager);
        });

      await Promise.all([deliver(), deliver()]);

      expect(effect).toHaveBeenCalledTimes(1);
    });

    it('releases the claim when the consumer fails', async () => {
      const eventId = randomUUID();
      const failing = dataSource.transaction(async (manager) => {
        await inbox.tryClaim('test-consumer', eventId, manager);
        throw new Error('consumer failed');
      });
      await expect(failing).rejects.toThrow('consumer failed');

      await expect(inbox.tryClaim('test-consumer', eventId, dataSource.manager)).resolves.toBe(true);
    });
  });

  it('marks all notifications of one user as read', async () => {
    const tenant = await createTenant();
    const [user, other] = [await createUser(tenant.id), await createUser(tenant.id)];
    await dataSource.manager.save(
      [user, user, other].map(({ id }) =>
        dataSource.manager.create(Notification, {
          tenantId: tenant.id,
          userId: id,
          type: NotificationType.SYSTEM_ALERT,
          title: 'Title',
          message: 'Message',
        }),
      ),
    );
    const service = new NotificationService(new NotificationRepository(dataSource.getRepository(Notification)));

    await TenantContextService.run(tenant.id, () => service.markAllAsRead(user.id));

    const rows = await dataSource.manager.findBy(Notification, { tenantId: tenant.id });
    for (const row of rows) {
      expect(row.read).toBe(row.userId === user.id);
      expect(row.readAt === null).toBe(row.userId !== user.id);
    }
  });

  it('awards each active incentive program once per completed booking', async () => {
    const tenant = await createTenant();
    const client = await createClient(tenant.id);
    const booking = await createBooking(client, { status: BookingStatus.COMPLETED });
    const open = await createBooking(client, { status: BookingStatus.CONFIRMED });
    const foreign = await createBooking(await createClient((await createTenant()).id), {
      status: BookingStatus.COMPLETED,
    });
    const program = (name: string, pointsPerBooking: number, active: boolean) =>
      dataSource.manager.create(Incentive, { tenantId: tenant.id, name, pointsPerBooking, active });
    await dataSource.manager.save([program('Loyalty', 10, true), program('Old', 5, false), program('Empty', 0, true)]);
    const service = new IncentivesService(null as never, null as never, null as never);

    await TenantContextService.run(tenant.id, async () => {
      for (const id of [booking.id, booking.id, open.id, foreign.id]) {
        await service.accrueForCompletedBooking(id, dataSource.manager);
      }
    });

    const entries = await dataSource.manager.find(IncentiveLedgerEntry);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      tenantId: tenant.id,
      clientId: client.id,
      bookingId: booking.id,
      points: 10,
      reason: 'Loyalty',
    });
  });

  it('purges soft-deleted rows behind ones that have to stay, booking before client', async () => {
    const tenant = await createTenant();
    const client = await createClient(tenant.id, daysAgo(400));
    const booking = await createBooking(client, { deletedAt: daysAgo(400) });
    const keptClient = await createClient(tenant.id, daysAgo(500));
    const keptBooking = await createBooking(keptClient, { deletedAt: daysAgo(500) });
    await dataSource.manager.save(
      dataSource.manager.create(Transaction, {
        tenantId: tenant.id,
        bookingId: keptBooking.id,
        type: TransactionType.INCOME,
        amount: 100,
        transactionDate: new Date(),
      }),
    );
    const service = new SoftDeleteRetentionService(
      dataSource.getRepository(Client),
      dataSource.getRepository(Profile),
      dataSource.getRepository(Booking),
      null as never,
    );

    await expect(service.processBatch()).resolves.toEqual({ bookings: 1, clients: 1, profiles: 0 });

    const remaining = await dataSource.manager.find(Client, { where: { tenantId: tenant.id }, withDeleted: true });
    expect(remaining.map((row) => row.id)).toEqual([keptClient.id]);
    await expect(dataSource.manager.exists(Booking, { where: { id: booking.id }, withDeleted: true })).resolves.toBe(
      false,
    );
  });
});
