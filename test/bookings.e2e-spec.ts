import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { createE2eApp } from './utils/create-e2e-app';
import { unwrapListData } from './utils/e2e-response';
import { seedTestDatabase } from './utils/seed-data';

describe('Bookings Workflow E2E Tests', () => {
  /** Half of the seeded package price (2000), taken on confirmation. */
  const DEPOSIT = 1000;
  let app: INestApplication;
  let adminToken: string;
  let packageId: string;
  let processingTypeId: string;
  let clientId: string;
  let bookingId: string;
  let tenantHost: string;

  beforeAll(async () => {
    // Get password from environment variable (after dotenv has loaded)
    const adminPassword = process.env.SEED_ADMIN_PASSWORD;

    // Validate required environment variable
    if (!adminPassword) {
      throw new Error('Missing required environment variable: SEED_ADMIN_PASSWORD');
    }

    app = await createE2eApp();

    // Seed Test DB and Get Tenant ID
    const dataSource = app.get(DataSource);
    const seedData = await seedTestDatabase(dataSource);
    const tenantId = seedData.tenantId;
    tenantHost = `${seedData.tenantId}.example.com`;

    // Login as seeded admin user
    const loginResponse = await request(app.getHttpServer()).post('/api/v1/auth/login').set('Host', tenantHost).send({
      email: seedData.admin.email,
      password: adminPassword,
    });

    adminToken = loginResponse.body.data.accessToken;

    packageId = seedData.pkg.id;
    processingTypeId = seedData.processingType.id;

    // Store tenantId for tests
    globalThis.testTenantId = tenantId;
  });

  afterAll(async () => {
    await app.close();
  });

  describe('Complete Booking Workflow', () => {
    it('Step 0: Create Client', async () => {
      const response = await request(app.getHttpServer())
        .post('/api/v1/clients')
        .set('Host', tenantHost)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          name: 'John Doe',
          email: 'john@example.com',
          phone: '+1234567890',
        })
        .expect(201);

      clientId = response.body.data.id;
      expect(clientId).toBeDefined();
    });

    it('Step 1: Create Booking (DRAFT)', async () => {
      const response = await request(app.getHttpServer())
        .post('/api/v1/bookings')
        .set('Host', tenantHost)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          clientId,
          eventDate: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
          packageId,
          processingTypeIds: [processingTypeId],
          depositPercentage: 50,
          startTime: '10:00',
        })
        .expect(201);

      expect(response.body.data.status).toBe('DRAFT');
      expect(response.body.data.clientId).toBe(clientId);
      bookingId = response.body.data.id;
    });

    it('Step 2: Get Booking Details', async () => {
      const response = await request(app.getHttpServer())
        .get(`/api/v1/bookings/${bookingId}`)
        .set('Host', tenantHost)
        .set('Authorization', `Bearer ${adminToken}`)
        .expect(200);

      expect(response.body.data.clientId).toBe(clientId);
      expect(response.body.data.client.name).toBe('John Doe');
    });

    it('Step 3: Confirm Booking (creates tasks + income)', async () => {
      const response = await request(app.getHttpServer())
        .patch(`/api/v1/bookings/${bookingId}/confirm`)
        .set('Host', tenantHost)
        .set('Authorization', `Bearer ${adminToken}`)
        .expect(200);

      expect(response.body.data.booking.status).toBe('CONFIRMED');
      expect(response.body.data.tasksCreated).toBe(1);
      expect(response.body.data.transactionId).toEqual(expect.any(String));
    });

    it('Step 4: Verify Tasks were Created', async () => {
      const response = await request(app.getHttpServer())
        .get('/api/v1/tasks')
        .set('Host', tenantHost)
        .set('Authorization', `Bearer ${adminToken}`)
        .expect(200);

      const tasks = unwrapListData<{ bookingId: string; status: string }>(response.body);
      const bookingTasks = tasks.filter((t) => t.bookingId === bookingId);
      expect(bookingTasks).toHaveLength(1);
      expect(bookingTasks[0]!.status).toBe('PENDING');
    });

    it('Step 5: Verify Income Transaction was Created', async () => {
      const response = await request(app.getHttpServer())
        .get('/api/v1/transactions')
        .set('Host', tenantHost)
        .set('Authorization', `Bearer ${adminToken}`)
        .expect(200);

      const transactions = unwrapListData<{ type: string; bookingId: string; amount: number | string }>(response.body);
      const income = transactions.filter((t) => t.type === 'INCOME' && t.bookingId === bookingId);
      expect(income.map(({ amount }) => Number(amount))).toEqual([DEPOSIT]);
    });

    it('Step 6: Record Payment and Verify Atomicity (Phase 2 Logic Check)', async () => {
      const paymentAmount = 500;
      await request(app.getHttpServer())
        .post(`/api/v1/bookings/${bookingId}/payments`)
        .set('Host', tenantHost)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          amount: paymentAmount,
          paymentMethod: 'E_PAYMENT',
          reference: 'REF-TEST-123',
        })
        .expect(201);

      // Verify Booking was updated (amountPaid)
      const bookingRes = await request(app.getHttpServer())
        .get(`/api/v1/bookings/${bookingId}`)
        .set('Host', tenantHost)
        .set('Authorization', `Bearer ${adminToken}`)
        .expect(200);

      expect(Number(bookingRes.body.data.amountPaid)).toBe(DEPOSIT + paymentAmount);

      // Verify Transaction was created
      const transactionsRes = await request(app.getHttpServer())
        .get('/api/v1/transactions')
        .set('Host', tenantHost)
        .set('Authorization', `Bearer ${adminToken}`)
        .expect(200);

      const transactions = unwrapListData<{ bookingId: string; description: string; amount: number | string }>(
        transactionsRes.body,
      );
      const paymentTx = transactions.find(
        (t) =>
          t.bookingId === bookingId &&
          t.description.includes('Payment for booking') &&
          Number(t.amount) === paymentAmount,
      );
      expect(paymentTx).toBeDefined();
    });
  });

  describe('Validation Tests', () => {
    it('should reject booking without required fields', async () => {
      await request(app.getHttpServer())
        .post('/api/v1/bookings')
        .set('Host', tenantHost)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          clientId,
          // Missing eventDate and packageId
        })
        .expect(400);
    });

    it('should reject confirming already confirmed booking', async () => {
      await request(app.getHttpServer())
        .patch(`/api/v1/bookings/${bookingId}/confirm`)
        .set('Host', tenantHost)
        .set('Authorization', `Bearer ${adminToken}`)
        .expect(400);
    });
  });
});
