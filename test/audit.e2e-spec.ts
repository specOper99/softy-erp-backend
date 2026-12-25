import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { Tenant } from '../src/modules/tenants/domain/entities/tenant.entity';
import { createE2eApp } from './utils/create-e2e-app';
import { seedTestDatabase } from './utils/seed-data';

describe('Audit Log E2E Tests', () => {
  let app: INestApplication;
  let accessToken: string;
  let tenantHost: string;
  let timeZone: string;
  let adminId: string;

  beforeAll(async () => {
    const adminPassword = process.env.SEED_ADMIN_PASSWORD;
    if (!adminPassword) {
      throw new Error('Missing required environment variable: SEED_ADMIN_PASSWORD');
    }

    app = await createE2eApp();

    // Seed database
    const dataSource = app.get(DataSource);
    const seedData = await seedTestDatabase(dataSource);
    adminId = seedData.admin.id;
    tenantHost = `${seedData.tenantId}.example.com`;
    timeZone = (await dataSource.getRepository(Tenant).findOneByOrFail({ id: seedData.tenantId })).timezone;

    const loginResponse = await request(app.getHttpServer()).post('/api/v1/auth/login').set('Host', tenantHost).send({
      email: seedData.admin.email,
      password: adminPassword,
    });

    accessToken = loginResponse.body.data?.accessToken;

    // Create some entities to generate audit logs
    for (const name of ['First Audit Package', 'Second Audit Package', 'Third Audit Package']) {
      await request(app.getHttpServer())
        .post('/api/v1/packages')
        .set('Host', tenantHost)
        .set('Authorization', `Bearer ${accessToken}`)
        .send({ name, description: 'Audited', price: 100 })
        .expect(201);
    }
  });

  afterAll(async () => {
    await app.close();
  });

  describe('Audit Log Retrieval', () => {
    describe('GET /api/v1/audit', () => {
      it('should return paginated audit logs', async () => {
        const response = await request(app.getHttpServer())
          .get('/api/v1/audit?limit=10')
          .set('Host', tenantHost)
          .set('Authorization', `Bearer ${accessToken}`)
          .expect(200);

        expect(response.body.data.data.length).toBeGreaterThanOrEqual(3);
      });

      it('should support cursor pagination', async () => {
        const page = async (cursor?: string) => {
          const response = await request(app.getHttpServer())
            .get(`/api/v1/audit?limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`)
            .set('Host', tenantHost)
            .set('Authorization', `Bearer ${accessToken}`)
            .expect(200);
          return response.body.data as { data: Array<{ id: string }>; nextCursor: string };
        };

        const first = await page();
        expect(first.data).toHaveLength(2);
        expect(first.nextCursor).toBeTruthy();
        const second = await page(first.nextCursor);

        expect(second.data.length).toBeGreaterThan(0);
        const firstIds = first.data.map(({ id }) => id);
        expect(second.data.filter(({ id }) => firstIds.includes(id))).toEqual([]);
      });

      it('says who recorded and who voided money, and from where', async () => {
        const send = (path: string, body: object) =>
          request(app.getHttpServer())
            .post(`/api/v1/${path}`)
            .set('Host', tenantHost)
            .set('Authorization', `Bearer ${accessToken}`)
            .send(body);
        const created = await send('transactions', {
          type: 'EXPENSE',
          amount: 75.5,
          category: 'Props',
          transactionDate: new Date().toISOString(),
        }).expect(201);
        const { id } = created.body.data as { id: string };
        const voided = await send(`transactions/${id}/void`, { reason: 'Typed twice' });
        expect(voided.status).toBeLessThan(300);

        // Written just after the answer went out, so the second entry can lag a moment.
        const readLog = async () => {
          const response = await request(app.getHttpServer())
            .get('/api/v1/audit?entityName=Transaction')
            .set('Host', tenantHost)
            .set('Authorization', `Bearer ${accessToken}`)
            .expect(200);
          return response.body.data.data as unknown[];
        };
        let log = await readLog();
        for (let attempt = 0; log.length < 2 && attempt < 20; attempt += 1) {
          await new Promise((resolve) => setTimeout(resolve, 100));
          log = await readLog();
        }

        const entry = { entityId: id, userId: adminId, userName: expect.any(String), ipAddress: expect.any(String) };
        expect(log).toEqual([
          expect.objectContaining({ ...entry, action: 'VOID', bySupport: false }),
          expect.objectContaining({
            ...entry,
            action: 'CREATE',
            newValues: expect.objectContaining({ type: 'EXPENSE', amount: 75.5 }),
          }),
        ]);
      });

      it('should filter by entity name', async () => {
        const response = await request(app.getHttpServer())
          .get('/api/v1/audit?entityName=ServicePackage')
          .set('Host', tenantHost)
          .set('Authorization', `Bearer ${accessToken}`)
          .expect(200);

        expect(response.body.data.data).toHaveLength(3);
        response.body.data.data.forEach((log: { entityName: string }) => {
          expect(log.entityName).toBe('ServicePackage');
        });
      });

      it('should filter by action', async () => {
        const response = await request(app.getHttpServer())
          .get('/api/v1/audit?action=CREATE')
          .set('Host', tenantHost)
          .set('Authorization', `Bearer ${accessToken}`)
          .expect(200);

        expect(response.body.data.data.length).toBeGreaterThanOrEqual(3);
        response.body.data.data.forEach((log: { action: string }) => {
          expect(log.action).toBe('CREATE');
        });
      });

      it('should filter by date range, including the last day', async () => {
        const search = async (startDate: string, endDate: string) => {
          const response = await request(app.getHttpServer())
            .get(`/api/v1/audit?startDate=${startDate}&endDate=${endDate}`)
            .set('Host', tenantHost)
            .set('Authorization', `Bearer ${accessToken}`)
            .expect(200);
          return response.body.data.data as unknown[];
        };
        const day = new Intl.DateTimeFormat('en-CA', { timeZone });
        const today = day.format(new Date());
        const yesterday = day.format(new Date(Date.now() - 24 * 60 * 60 * 1000));

        expect(await search(yesterday, yesterday)).toEqual([]);
        expect((await search(today, today)).length).toBeGreaterThanOrEqual(3);
      });

      it('should fail without authentication', async () => {
        await request(app.getHttpServer()).get('/api/v1/audit').set('Host', tenantHost).expect(401);
      });
    });

    describe('GET /api/v1/audit/:id', () => {
      it('should return specific audit log', async () => {
        // First get some logs
        const listResponse = await request(app.getHttpServer())
          .get('/api/v1/audit?limit=1')
          .set('Host', tenantHost)
          .set('Authorization', `Bearer ${accessToken}`)
          .expect(200);

        const logId = listResponse.body.data.data[0].id;
        const response = await request(app.getHttpServer())
          .get(`/api/v1/audit/${logId}`)
          .set('Host', tenantHost)
          .set('Authorization', `Bearer ${accessToken}`)
          .expect(200);

        expect(response.body.data.id).toBe(logId);
      });

      it('should return 404 for non-existent log', async () => {
        await request(app.getHttpServer())
          .get('/api/v1/audit/ffffffff-ffff-ffff-ffff-ffffffffffff')
          .set('Host', tenantHost)
          .set('Authorization', `Bearer ${accessToken}`)
          .expect(404);
      });
    });
  });
});
