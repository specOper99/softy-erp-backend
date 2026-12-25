import type { NestExpressApplication } from '@nestjs/platform-express';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { createE2eApp } from '../test/utils/create-e2e-app';
import { PasswordHashService } from './common/services/password-hash.service';
import { AuditLog } from './modules/audit/domain/entities/audit-log.entity';
import { TokenService } from './modules/auth/application/token.service';
import { Booking } from './modules/bookings/domain/entities/booking.entity';
import { ProcessingType } from './modules/bookings/domain/entities/processing-type.entity';
import { BookingStatus } from './modules/bookings/domain/enums/booking-status.enum';
import { ServicePackage } from './modules/catalog/domain/entities/service-package.entity';
import { Client } from './modules/clients/domain/entities/client.entity';
import { EmployeeWallet } from './modules/finance/domain/entities/employee-wallet.entity';
import { PurchaseInvoice } from './modules/finance/domain/entities/purchase-invoice.entity';
import {
  RecurringFrequency,
  RecurringTransaction,
} from './modules/finance/domain/entities/recurring-transaction.entity';
import { Transaction } from './modules/finance/domain/entities/transaction.entity';
import { Vendor } from './modules/finance/domain/entities/vendor.entity';
import { TransactionType } from './modules/finance/domain/enums/transaction-type.enum';
import { Attendance } from './modules/hr/domain/entities/attendance.entity';
import { PayrollRun } from './modules/hr/domain/entities/payroll-run.entity';
import { Profile } from './modules/hr/domain/entities/profile.entity';
import { StaffAvailabilitySlot } from './modules/hr/domain/entities/staff-availability-slot.entity';
import { ContractType } from './modules/hr/domain/enums/contract-type.enum';
import { Notification } from './modules/notifications/domain/entities/notification.entity';
import { NotificationType } from './modules/notifications/domain/enums/notification.enum';
import { PlatformAuthService } from './modules/platform/application/platform-auth.service';
import { PlatformAuditLog } from './modules/platform/domain/entities/platform-audit-log.entity';
import { PlatformUser } from './modules/platform/domain/entities/platform-user.entity';
import { PlatformAction } from './modules/platform/domain/enums/platform-action.enum';
import { PlatformRole } from './modules/platform/domain/enums/platform-role.enum';
import { TaskAssignee } from './modules/tasks/domain/entities/task-assignee.entity';
import { Task } from './modules/tasks/domain/entities/task.entity';
import { TaskAssigneeRole } from './modules/tasks/domain/enums/task-assignee-role.enum';
import { TaskStatus } from './modules/tasks/domain/enums/task-status.enum';
import { SubscriptionPlan } from './modules/tenants/domain/enums/subscription-plan.enum';
import { Tenant } from './modules/tenants/domain/entities/tenant.entity';
import { User } from './modules/users/domain/entities/user.entity';
import { Role } from './modules/users/domain/enums/role.enum';
import { WebhookDelivery } from './modules/webhooks/domain/entities/webhook-delivery.entity';
import { Webhook } from './modules/webhooks/domain/entities/webhook.entity';

const DAY = '2032-03-10';
/** Half past midnight on DAY in Baghdad, which is still the day before in UTC. */
const EARLY_ON_DAY = '2032-03-09T21:30:00.000Z';
const RANGE = { startDate: '2032-03-01', endDate: '2032-03-31' };

/** Every list a studio user can open. The filters of each are read from the API document, so none can be forgotten. */
const TENANT_LISTS = [
  'bookings',
  'bookings/cursor',
  'bookings/export',
  'clients',
  'clients/export',
  'tasks',
  'tasks/cursor',
  'tasks/cursor/no-filters',
  'tasks/export',
  'packages',
  'packages/cursor',
  'packages/cursor/no-filters',
  'users',
  'users/cursor',
  'hr/profiles',
  'hr/profiles/cursor',
  'hr/profiles/cursor/no-filters',
  'hr/attendance',
  'hr/staff-availability',
  'hr/payroll/history',
  'hr/payroll/history/cursor',
  'processing-types',
  'transactions',
  'transactions/cursor',
  'transactions/export',
  'finance/recurring-transactions',
  'finance/recurring-transactions/cursor',
  'finance/vendors',
  'finance/purchase-invoices',
  'wallets',
  'wallets/cursor',
  'audit',
  'webhooks',
  'webhooks/deliveries',
  'notifications',
];
const PLATFORM_LISTS = ['platform/tenants', 'platform/audit/logs'];
/** Position in the list, not a filter; `cursor` is covered by its own test. */
const PAGING = new Set(['cursor', 'page', 'skip', 'offset']);

interface Studio {
  tenantId: string;
  token: string;
  adminId: string;
  staffId: string;
  assistantId: string;
  clientId: string;
  packageId: string;
  bookingId: string;
  processingTypeId: string;
  webhookId: string;
}

describe('List endpoints (whole application, real database)', () => {
  let app: NestExpressApplication;
  let dataSource: DataSource;
  let studio: Studio;
  let other: Studio;
  let platformToken: string;
  const parameters = new Map<string, string[]>();

  /** Both studios get the same names and dates, so only the tenant check can keep them apart. */
  const seedStudio = async (): Promise<Studio> => {
    const tenant = await dataSource.getRepository(Tenant).save({
      name: 'Studio Zainab',
      slug: `lists-${randomUUID()}`,
      timezone: 'Asia/Baghdad',
      subscriptionPlan: SubscriptionPlan.PRO,
    });
    const tenantId = tenant.id;
    const createUser = (role: Role, name: string) =>
      dataSource
        .getRepository(User)
        .save({ email: `${name}.${randomUUID()}@studio.test`, passwordHash: 'x', role, isActive: true, tenantId });
    const admin = await createUser(Role.ADMIN, 'owner');
    const staff = await createUser(Role.FIELD_STAFF, 'photographer');
    const assistant = await createUser(Role.FIELD_STAFF, 'assistant');
    await dataSource.getRepository(Profile).save([
      {
        userId: staff.id,
        firstName: 'Zainab',
        lastName: 'Hadi',
        jobTitle: 'Photographer',
        phone: '0771 000 1111',
        department: 'Field',
        contractType: ContractType.FULL_TIME,
        tenantId,
      },
      { userId: assistant.id, firstName: 'Omar', lastName: 'Salim', contractType: ContractType.PART_TIME, tenantId },
    ]);

    const client = await dataSource.getRepository(Client).save({
      name: 'Zainab Karim',
      email: `${randomUUID()}@client.test`,
      phone: '+964 770 123 4567',
      tags: ['vip'],
      tenantId,
    });
    const pkg = await dataSource
      .getRepository(ServicePackage)
      .save({ name: 'Zainab Wedding', description: 'Day', price: 1000, tenantId });
    const processingType = await dataSource
      .getRepository(ProcessingType)
      .save({ packageId: pkg.id, name: 'Photography', tenantId });
    const booking = await dataSource.getRepository(Booking).save({
      clientId: client.id,
      packageId: pkg.id,
      eventDate: new Date(EARLY_ON_DAY),
      startTime: '10:00',
      status: BookingStatus.CONFIRMED,
      subTotal: 1000,
      discountAmount: 0,
      taxRate: 0,
      taxAmount: 0,
      totalPrice: 1000,
      depositPercentage: 0,
      depositAmount: 0,
      amountPaid: 0,
      refundAmount: 0,
      notes: 'Zainab garden',
      tenantId,
    });
    const task = await dataSource.getRepository(Task).save({
      bookingId: booking.id,
      processingTypeId: processingType.id,
      assignedUserId: staff.id,
      status: TaskStatus.PENDING,
      dueDate: new Date(EARLY_ON_DAY),
      notes: 'Zainab album',
      tenantId,
    });
    await dataSource.getRepository(TaskAssignee).save([
      { taskId: task.id, userId: staff.id, role: TaskAssigneeRole.LEAD, tenantId },
      { taskId: task.id, userId: assistant.id, role: TaskAssigneeRole.ASSISTANT, tenantId },
    ]);

    const transactions = await dataSource.getRepository(Transaction).save(
      [TransactionType.INCOME, TransactionType.EXPENSE].map((type) => ({
        type,
        amount: 100,
        exchangeRate: 1,
        category: 'Zainab',
        bookingId: type === TransactionType.INCOME ? booking.id : undefined,
        transactionDate: new Date(EARLY_ON_DAY),
        tenantId,
      })),
    );
    await dataSource.getRepository(RecurringTransaction).save({
      name: 'Rent',
      type: TransactionType.EXPENSE,
      amount: 10,
      frequency: RecurringFrequency.MONTHLY,
      startDate: DAY,
      nextRunDate: DAY,
      tenantId,
    });
    const vendor = await dataSource.getRepository(Vendor).save({ name: 'Print shop', tenantId });
    await dataSource.getRepository(PurchaseInvoice).save({
      vendorId: vendor.id,
      invoiceNumber: 'INV-1',
      invoiceDate: new Date(EARLY_ON_DAY),
      totalAmount: 100,
      transactionId: transactions[1]!.id,
      tenantId,
    });
    await dataSource
      .getRepository(EmployeeWallet)
      .save({ userId: staff.id, pendingBalance: 0, payableBalance: 0, tenantId });
    await dataSource
      .getRepository(PayrollRun)
      .save({ totalEmployees: 1, totalPayout: 1, processedAt: new Date(EARLY_ON_DAY), tenantId });
    await dataSource.getRepository(Attendance).save({ userId: staff.id, date: DAY as unknown as Date, tenantId });
    await dataSource.getRepository(StaffAvailabilitySlot).save({
      userId: staff.id,
      dayOfWeek: 1,
      startTime: '09:00',
      endTime: '17:00',
      effectiveFrom: DAY as unknown as Date,
      tenantId,
    });
    await dataSource.getRepository(AuditLog).save({
      userId: admin.id,
      action: 'UPDATE',
      entityName: 'Booking',
      entityId: booking.id,
      createdAt: new Date(EARLY_ON_DAY),
      tenantId,
    });
    const webhook = await dataSource
      .getRepository(Webhook)
      .save({ url: 'https://example.test/hook', events: ['booking.created'], secret: 'x', tenantId });
    await dataSource
      .getRepository(WebhookDelivery)
      .save({ webhookId: webhook.id, eventType: 'booking.created', requestBody: {}, tenantId });
    await dataSource.getRepository(Notification).save({
      userId: admin.id,
      type: NotificationType.BOOKING_CREATED,
      title: 'Zainab',
      message: 'New booking',
      read: true,
      tenantId,
    });

    return {
      tenantId,
      token: app.get(TokenService).signAccessToken(admin),
      adminId: admin.id,
      staffId: staff.id,
      assistantId: assistant.id,
      clientId: client.id,
      packageId: pkg.id,
      bookingId: booking.id,
      processingTypeId: processingType.id,
      webhookId: webhook.id,
    };
  };

  /** A value that matches the seeded rows, for each filter of `path`. */
  const filterValues = (path: string): Record<string, string> => {
    const isHr = path.startsWith('hr/');
    return {
      search: 'zainab',
      ...RANGE,
      limit: '5',
      take: '5',
      sortBy: 'eventDate',
      sortOrder: 'ASC',
      status: path.startsWith('users') ? 'active' : path.startsWith('tasks') ? 'PENDING' : 'CONFIRMED',
      packageId: studio.packageId,
      clientId: studio.clientId,
      bookingId: studio.bookingId,
      processingTypeId: studio.processingTypeId,
      assignedUserId: studio.staffId,
      hasBalance: 'true',
      unassigned: 'false',
      webhookId: studio.webhookId,
      userId: isHr ? studio.staffId : studio.adminId,
      minPrice: '1',
      maxPrice: '5000',
      tags: 'vip',
      role: Role.FIELD_STAFF,
      isActive: 'true',
      department: 'Field',
      contractType: ContractType.FULL_TIME,
      dueDateStart: RANGE.startDate,
      dueDateEnd: RANGE.endDate,
      type: path === 'notifications' ? NotificationType.BOOKING_CREATED : TransactionType.INCOME,
      read: 'true',
      includeDeleted: 'true',
      entityName: 'Booking',
      action: 'UPDATE',
      ...(path === 'platform/tenants' && {
        status: 'ACTIVE',
        plan: SubscriptionPlan.PRO,
        minRiskScore: '0',
        createdAfter: '2020-01-01',
        createdBefore: '2099-01-01',
      }),
      ...(path === 'platform/audit/logs' && {
        platformUserId: randomUUID(),
        targetTenantId: studio.tenantId,
        action: 'TENANT_CREATED',
      }),
    };
  };

  const get = (path: string, query: Record<string, string> = {}, token = studio.token) =>
    request(app.getHttpServer()).get(`/api/v1/${path}`).query(query).set('Authorization', `Bearer ${token}`);

  /** Rows of a JSON list in any of the shapes used, or the data lines of a CSV. */
  const countRows = (response: request.Response): number => {
    if (response.type !== 'application/json') return response.text.trim().split('\n').length - 1;
    let body = response.body as unknown;
    while (body && typeof body === 'object' && !Array.isArray(body)) {
      const { data, items, logs, tenants } = body as Record<string, unknown>;
      body = data ?? items ?? logs ?? tenants;
    }
    return Array.isArray(body) ? body.length : -1;
  };

  const queriesFor = (path: string): Array<Record<string, string>> => {
    const values = filterValues(path);
    const filters = parameters.get(path)!.filter((name) => !PAGING.has(name));
    const missing = filters.filter((name) => values[name.replace('[]', '')] === undefined);
    if (missing.length > 0) throw new Error(`Add a sample value for the new filter(s) of ${path}: ${missing.join()}`);
    const all = Object.fromEntries(filters.map((name) => [name, values[name.replace('[]', '')]!]));
    return [{}, ...Object.entries(all).map(([name, value]) => ({ [name]: value })), all];
  };

  beforeAll(async () => {
    app = await createE2eApp();
    // One fixed port: opening one per request can meet a port that another program has just taken.
    await app.listen(0, '127.0.0.1');
    dataSource = app.get(DataSource);
    const document = SwaggerModule.createDocument(app, new DocumentBuilder().build());
    for (const [path, item] of Object.entries(document.paths)) {
      const query = (item.get?.parameters ?? []).flatMap((p) => {
        if (!('in' in p) || p.in !== 'query') return [];
        const isList = !!p.schema && 'type' in p.schema && p.schema.type === 'array';
        return [isList ? `${p.name}[]` : p.name];
      });
      parameters.set(path.replace('/api/v1/', ''), query);
    }

    studio = await seedStudio();
    other = await seedStudio();

    const email = `${randomUUID()}@platform.test`;
    const password = randomUUID();
    await dataSource.getRepository(PlatformUser).save({
      email,
      fullName: 'Operator',
      passwordHash: await app.get(PasswordHashService).hash(password),
      role: PlatformRole.SUPER_ADMIN,
      status: 'active',
    });
    platformToken = (await app.get(PlatformAuthService).login(email, password)).accessToken!;
  }, 120_000);

  afterAll(async () => app?.close());

  it.each(TENANT_LISTS)('%s answers with every filter, and only with rows of its own studio', async (path) => {
    for (const query of queriesFor(path)) {
      const response = await get(path, query);
      const label = `${path}?${new URLSearchParams(query)}`;
      expect({ label, status: response.status, body: response.status === 200 ? undefined : response.body }).toEqual({
        label,
        status: 200,
        body: undefined,
      });
      expect({ label, found: countRows(response) > 0 }).toEqual({ label, found: true });

      const text = response.text;
      const leaked = Object.values(other).filter((value) => text.includes(value));
      expect({ label, leaked }).toEqual({ label, leaked: [] });
    }
  });

  it.each(TENANT_LISTS.filter((path) => path.includes('cursor')))('%s pages on with a cursor', async (path) => {
    const first = await get(path, { limit: '1' });
    const cursor = (first.body.data?.nextCursor ?? first.body.nextCursor ?? first.body.meta?.nextCursor) as
      | string
      | null;
    if (cursor) await get(path, { limit: '1', cursor }).expect(200);
  });

  it.each(PLATFORM_LISTS)('%s answers with every filter', async (path) => {
    for (const query of queriesFor(path)) {
      const response = await get(path, query, platformToken);
      expect({ query, status: response.status }).toEqual({ query, status: 200 });
      expect(countRows(response)).toBeGreaterThanOrEqual(0);
    }
  });

  it.each([
    ['bookings', 'startDate', 'endDate'],
    ['bookings/cursor', 'startDate', 'endDate'],
    ['tasks', 'dueDateStart', 'dueDateEnd'],
    ['tasks/cursor', 'dueDateStart', 'dueDateEnd'],
    ['transactions', 'startDate', 'endDate'],
    ['transactions/cursor', 'startDate', 'endDate'],
    ['hr/attendance', 'startDate', 'endDate'],
    ['audit', 'startDate', 'endDate'],
  ])('%s filters by whole days of the studio, also with only one end given', async (path, from, to) => {
    const found = async (query: Record<string, string>) => countRows(await get(path, query).expect(200)) > 0;

    expect(await found({ [from]: DAY, [to]: DAY })).toBe(true);
    expect(await found({ [from]: '2032-03-09', [to]: '2032-03-09' })).toBe(false);
    expect(await found({ [from]: '2032-03-11', [to]: '2032-03-11' })).toBe(false);
    expect(await found({ [from]: DAY })).toBe(true);
    expect(await found({ [from]: '2032-03-11' })).toBe(false);
    expect(await found({ [to]: DAY })).toBe(true);
  });

  it.each([
    ['bookings', 'hasBalance', 'true', 'false'],
    ['bookings/cursor', 'hasBalance', 'true', 'false'],
    ['bookings/export', 'hasBalance', 'true', 'false'],
    ['tasks', 'unassigned', 'false', 'true'],
    ['tasks/cursor', 'unassigned', 'false', 'true'],
  ])('%s filters by %s both ways and refuses other values', async (path, filter, matching, other) => {
    expect(countRows(await get(path, { [filter]: matching }).expect(200))).toBe(1);
    expect(countRows(await get(path, { [filter]: other }).expect(200))).toBe(0);
    await get(path, { [filter]: 'maybe' }).expect(400);
  });

  it('keeps a full timestamp exact in the audit log', async () => {
    const found = async (query: Record<string, string>) => countRows(await get('audit', query).expect(200));

    expect(await found({ startDate: EARLY_ON_DAY, endDate: EARLY_ON_DAY })).toBe(1);
    expect(await found({ startDate: '2032-03-09T21:30:00.001Z' })).toBe(0);
    expect(await found({ startDate: '2032-03-09T00:00:00Z', endDate: '2032-03-09T21:29:59.999Z' })).toBe(0);
  });

  it.each(['transactions', 'transactions/cursor', 'hr/attendance', 'audit'])(
    '%s refuses a day that does not exist',
    async (path) => {
      await get(path, { startDate: '2032-02-30' }).expect(400);
    },
  );

  it('filters the platform audit log by whole UTC days', async () => {
    const operator = await dataSource.getRepository(PlatformUser).findOneByOrFail({ status: 'active' });
    await dataSource.getRepository(PlatformAuditLog).save({
      platformUserId: operator.id,
      action: PlatformAction.TENANT_CREATED,
      targetTenantId: studio.tenantId,
      ipAddress: '127.0.0.1',
      performedAt: new Date('2032-03-10T23:30:00.000Z'),
    });
    const found = async (startDate: string, endDate: string) =>
      countRows(
        await get('platform/audit/logs', { startDate, endDate, targetTenantId: studio.tenantId }, platformToken).expect(
          200,
        ),
      );

    expect(await found(DAY, DAY)).toBe(1);
    expect(await found('2032-03-09', '2032-03-09')).toBe(0);
    expect(await found('2032-03-11', '2032-03-11')).toBe(0);
    expect(await found(DAY, '2032-03-10T23:29:59Z')).toBe(0);
    await get('platform/audit/logs', { endDate: 'yesterday' }, platformToken).expect(400);
  });

  it('finds a platform tenant by name', async () => {
    const response = await get('platform/tenants', { search: 'studio zainab' }, platformToken).expect(200);
    expect(response.text).toContain(studio.tenantId);
  });

  const searches: Array<[string, string, string]> = [
    ['a client phone typed locally', 'bookings', '0770 123 4567'],
    ['a client phone typed internationally', 'bookings/cursor', '+9647701234567'],
    ['a client phone in Arabic digits', 'bookings/export', '٠٧٧٠١٢٣'],
    ['a client phone', 'clients', '07701234567'],
    ['a first and last name', 'users', 'zainab hadi'],
    ['a last name', 'users/cursor', 'hadi'],
    ['a job title', 'hr/profiles', 'photogr'],
    ['a phone', 'hr/profiles/cursor', '+964771000'],
    ['an email', 'hr/profiles', 'photographer.'],
    ['a client name', 'tasks', 'karim'],
    ['the name of a second assignee', 'tasks', 'omar salim'],
    ['the email of a second assignee', 'tasks/cursor', 'assistant.'],
  ];
  it.each(searches)('search by %s finds one row in %s', async (_what, path, search) => {
    const response = await get(path, { search }).expect(200);
    expect(countRows(response)).toBe(1);
  });

  it('shows a user once, also when email and profile both match, and pages through all matches', async () => {
    const seen: string[] = [];
    let cursor: string | null | undefined;
    do {
      const response = await get('users/cursor', { search: '.test', limit: '1', ...(cursor ? { cursor } : {}) });
      const page = (response.body.data?.data ? response.body.data : response.body) as {
        data: Array<{ id: string }>;
        nextCursor?: string | null;
        meta?: { nextCursor?: string | null };
      };
      seen.push(...page.data.map((user) => user.id));
      cursor = page.nextCursor ?? page.meta?.nextCursor;
    } while (cursor && seen.length < 10);
    expect(seen.sort()).toEqual([studio.adminId, studio.staffId, studio.assistantId].sort());
  });
});
