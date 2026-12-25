import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { createE2eApp } from './utils/create-e2e-app';
import { unwrapListData } from './utils/e2e-response';
import { seedTestDatabase } from './utils/seed-data';

describe('Time Entries E2E Tests', () => {
  let app: INestApplication;
  let accessToken: string;
  let createdTaskId: string;
  let activeTimerId: string;
  let tenantHost: string;

  beforeAll(async () => {
    const adminPassword = process.env.SEED_ADMIN_PASSWORD;
    if (!adminPassword) {
      throw new Error('Missing required environment variable: SEED_ADMIN_PASSWORD');
    }

    app = await createE2eApp();

    // Seed database
    const dataSource = app.get(DataSource);
    const seedData = await seedTestDatabase(dataSource);
    tenantHost = `${seedData.tenantId}.example.com`;

    const loginResponse = await request(app.getHttpServer()).post('/api/v1/auth/login').set('Host', tenantHost).send({
      email: seedData.admin.email,
      password: adminPassword,
    });

    accessToken = loginResponse.body.data?.accessToken;
    const post = (path: string, body: object) =>
      request(app.getHttpServer())
        .post(`/api/v1/${path}`)
        .set('Host', tenantHost)
        .set('Authorization', `Bearer ${accessToken}`)
        .send(body)
        .expect(201);

    const booking = await post('bookings', {
      clientId: seedData.client.id,
      eventDate: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
      packageId: seedData.pkg.id,
      processingTypeIds: [seedData.processingType.id],
      startTime: '10:00',
    });
    const bookingId = booking.body.data.id as string;

    // Confirming the booking creates its task.
    await request(app.getHttpServer())
      .patch(`/api/v1/bookings/${bookingId}/confirm`)
      .set('Host', tenantHost)
      .set('Authorization', `Bearer ${accessToken}`)
      .expect(200);
    const tasksRes = await request(app.getHttpServer())
      .get('/api/v1/tasks')
      .set('Host', tenantHost)
      .set('Authorization', `Bearer ${accessToken}`)
      .expect(200);
    const task = unwrapListData<{ bookingId: string; id: string }>(tasksRes.body).find(
      (candidate) => candidate.bookingId === bookingId,
    );
    if (!task) throw new Error('Confirming the booking created no task');
    createdTaskId = task.id;
  });

  afterAll(async () => {
    await app.close();
  });

  describe('Timer Flow', () => {
    describe('POST /api/v1/tasks/time-entries/start', () => {
      it('should start a new timer', async () => {
        const response = await request(app.getHttpServer())
          .post('/api/v1/tasks/time-entries/start')
          .set('Host', tenantHost)
          .set('Authorization', `Bearer ${accessToken}`)
          .send({
            taskId: createdTaskId,
            billable: true,
            notes: 'Starting work on E2E test task',
          })
          .expect(201);

        expect(response.body.data).toHaveProperty('id');
        expect(response.body.data.status).toBe('RUNNING');
        activeTimerId = response.body.data.id;
      });

      it('should fail when starting timer with active one', async () => {
        await request(app.getHttpServer())
          .post('/api/v1/tasks/time-entries/start')
          .set('Host', tenantHost)
          .set('Authorization', `Bearer ${accessToken}`)
          .send({
            taskId: createdTaskId,
          })
          .expect(400);
      });
    });

    describe('GET /api/v1/tasks/time-entries/active', () => {
      it('should return active timer', async () => {
        const response = await request(app.getHttpServer())
          .get('/api/v1/tasks/time-entries/active')
          .set('Host', tenantHost)
          .set('Authorization', `Bearer ${accessToken}`)
          .expect(200);

        expect(response.body.data).toHaveProperty('id');
        expect(response.body.data.status).toBe('RUNNING');
      });
    });

    describe('POST /api/v1/tasks/time-entries/:id/stop', () => {
      it('should stop active timer', async () => {
        const response = await request(app.getHttpServer())
          .post(`/api/v1/tasks/time-entries/${activeTimerId}/stop`)
          .set('Host', tenantHost)
          .set('Authorization', `Bearer ${accessToken}`)
          .send({
            notes: 'Finished work',
          })
          .expect(201);

        expect(response.body.data.status).toBe('STOPPED');
        expect(response.body.data.durationMinutes).toBeDefined();
      });

      it('should fail stopping already stopped timer', async () => {
        await request(app.getHttpServer())
          .post(`/api/v1/tasks/time-entries/${activeTimerId}/stop`)
          .set('Host', tenantHost)
          .set('Authorization', `Bearer ${accessToken}`)
          .expect(400);
      });
    });

    describe('GET /api/v1/tasks/time-entries/task/:taskId', () => {
      it('should return time entries for task', async () => {
        const response = await request(app.getHttpServer())
          .get(`/api/v1/tasks/time-entries/task/${createdTaskId}`)
          .set('Host', tenantHost)
          .set('Authorization', `Bearer ${accessToken}`)
          .expect(200);

        expect(response.body.data).toBeInstanceOf(Array);
        expect(response.body.data.length).toBeGreaterThan(0);
      });
    });
  });

  describe('Time Entry Management', () => {
    describe('PATCH /api/v1/tasks/time-entries/:id', () => {
      it('should update time entry notes', async () => {
        const response = await request(app.getHttpServer())
          .patch(`/api/v1/tasks/time-entries/${activeTimerId}`)
          .set('Host', tenantHost)
          .set('Authorization', `Bearer ${accessToken}`)
          .send({
            notes: 'Updated notes for E2E test',
            billable: false,
          })
          .expect(200);

        expect(response.body.data.notes).toBe('Updated notes for E2E test');
        expect(response.body.data.billable).toBe(false);
      });
    });

    describe('DELETE /api/v1/tasks/time-entries/:id', () => {
      it('should delete time entry', async () => {
        await request(app.getHttpServer())
          .delete(`/api/v1/tasks/time-entries/${activeTimerId}`)
          .set('Host', tenantHost)
          .set('Authorization', `Bearer ${accessToken}`)
          .expect(200);
      });

      it('should return 404 for deleted entry', async () => {
        await request(app.getHttpServer())
          .get(`/api/v1/tasks/time-entries/${activeTimerId}`)
          .set('Host', tenantHost)
          .set('Authorization', `Bearer ${accessToken}`)
          .expect(404);
      });
    });
  });
});
