import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { Task } from '../src/modules/tasks/domain/entities/task.entity';
import { createE2eApp } from './utils/create-e2e-app';
import { unwrapListData } from './utils/e2e-response';
import { seedBooking } from './utils/finance-harness';
import { seedTestDatabase } from './utils/seed-data';

describe('Tasks Module E2E Tests', () => {
  let app: INestApplication;
  let accessToken: string;
  let tenantHost: string;
  let adminTaskId: string;
  let staffTaskId: string;

  beforeAll(async () => {
    const adminPassword = process.env.SEED_ADMIN_PASSWORD;
    if (!adminPassword) {
      throw new Error('Missing required environment variable: SEED_ADMIN_PASSWORD');
    }

    app = await createE2eApp();

    const dataSource = app.get(DataSource);
    const seedData = await seedTestDatabase(dataSource);
    tenantHost = `${seedData.tenantId}.example.com`;

    // Login as admin
    const loginResponse = await request(app.getHttpServer()).post('/api/v1/auth/login').set('Host', tenantHost).send({
      email: seedData.admin.email,
      password: adminPassword,
    });

    accessToken = loginResponse.body.data?.accessToken;

    const booking = await seedBooking(dataSource, seedData.tenantId);
    const tasks = await dataSource.getRepository(Task).save(
      [seedData.admin.id, seedData.staff.id].map((assignedUserId) => ({
        bookingId: booking.id,
        processingTypeId: seedData.processingType.id,
        assignedUserId,
        commissionSnapshot: 0,
        tenantId: seedData.tenantId,
      })),
    );
    [adminTaskId, staffTaskId] = tasks.map(({ id }) => id) as [string, string];
  });

  afterAll(async () => {
    await app.close();
  });

  describe('GET /api/v1/tasks', () => {
    it('should return all tasks (Admin/OpsManager)', async () => {
      const response = await request(app.getHttpServer())
        .get('/api/v1/tasks')
        .set('Host', tenantHost)
        .set('Authorization', `Bearer ${accessToken}`)
        .expect(200);

      const ids = unwrapListData<{ id: string }>(response.body).map(({ id }) => id);
      expect(ids.sort()).toEqual([adminTaskId, staffTaskId].sort());
    });

    it('should fail without authentication', async () => {
      await request(app.getHttpServer()).get('/api/v1/tasks').set('Host', tenantHost).expect(401);
    });
  });

  describe('GET /api/v1/tasks/my-tasks', () => {
    it('should return current user tasks', async () => {
      const response = await request(app.getHttpServer())
        .get('/api/v1/tasks/my-tasks')
        .set('Host', tenantHost)
        .set('Authorization', `Bearer ${accessToken}`)
        .expect(200);

      expect(unwrapListData<{ id: string }>(response.body).map(({ id }) => id)).toEqual([adminTaskId]);
    });
  });

  describe('Task Lifecycle', () => {
    it('should return one task with its booking and client', async () => {
      const response = await request(app.getHttpServer())
        .get(`/api/v1/tasks/${staffTaskId}`)
        .set('Host', tenantHost)
        .set('Authorization', `Bearer ${accessToken}`)
        .expect(200);

      expect(response.body.data.id).toBe(staffTaskId);
      expect(response.body.data.booking.client.name).toBe('Client');
    });

    it('should return 404 for non-existent task', async () => {
      await request(app.getHttpServer())
        .get('/api/v1/tasks/00000000-0000-0000-0000-000000000000')
        .set('Host', tenantHost)
        .set('Authorization', `Bearer ${accessToken}`)
        .expect(404);
    });
  });

  describe('GET /api/v1/tasks/cursor', () => {
    it('should implement cursor-based pagination', async () => {
      const page = async (cursor = '') => {
        const response = await request(app.getHttpServer())
          .get(`/api/v1/tasks/cursor?limit=1${cursor && `&cursor=${encodeURIComponent(cursor)}`}`)
          .set('Host', tenantHost)
          .set('Authorization', `Bearer ${accessToken}`)
          .expect(200);
        return response.body.data as { data: Array<{ id: string }>; nextCursor: string | null };
      };

      const first = await page();
      expect(first.nextCursor).toBeTruthy();
      const second = await page(first.nextCursor!);

      expect([...first.data, ...second.data].map(({ id }) => id).sort()).toEqual([adminTaskId, staffTaskId].sort());
    });
  });
});
