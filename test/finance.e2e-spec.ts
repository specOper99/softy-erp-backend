import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { createE2eApp } from './utils/create-e2e-app';
import { unwrapListData } from './utils/e2e-response';
import { seedTestDatabase } from './utils/seed-data';

describe('Finance Module E2E Tests', () => {
  let app: INestApplication;
  let accessToken: string;
  let createdTransactionId: string;
  let tenantHost: string;
  let clientId: string;
  let packageId: string;

  const post = (path: string, body: object) =>
    request(app.getHttpServer())
      .post(`/api/v1/${path}`)
      .set('Host', tenantHost)
      .set('Authorization', `Bearer ${accessToken}`)
      .send(body);

  let bookedDays = 0;
  const createConfirmedBooking = async (): Promise<string> => {
    const booking = await post('bookings', {
      clientId,
      eventDate: new Date(Date.now() + (30 + bookedDays++) * 24 * 60 * 60 * 1000).toISOString(),
      packageId,
      startTime: '10:00',
    }).expect(201);
    const id = booking.body.data.id as string;
    await request(app.getHttpServer())
      .patch(`/api/v1/bookings/${id}/confirm`)
      .set('Host', tenantHost)
      .set('Authorization', `Bearer ${accessToken}`)
      .expect(200);
    return id;
  };

  beforeAll(async () => {
    const adminPassword = process.env.SEED_ADMIN_PASSWORD;
    if (!adminPassword) {
      throw new Error('Missing required environment variable: SEED_ADMIN_PASSWORD');
    }

    app = await createE2eApp();

    // Seed database and get tenant
    const dataSource = app.get(DataSource);
    const seedData = await seedTestDatabase(dataSource);
    tenantHost = `${seedData.tenantId}.example.com`;
    clientId = seedData.client.id;
    packageId = seedData.pkg.id;

    // Login as admin
    const loginResponse = await request(app.getHttpServer()).post('/api/v1/auth/login').set('Host', tenantHost).send({
      email: seedData.admin.email,
      password: adminPassword,
    });

    accessToken = loginResponse.body.data?.accessToken;
  });

  afterAll(async () => {
    await app.close();
  });

  // ============ TRANSACTIONS TESTS ============
  describe('Transactions', () => {
    describe('POST /api/v1/transactions', () => {
      it('should create a transaction (Admin/OpsManager)', async () => {
        const response = await post('transactions', {
          type: 'INCOME',
          amount: 1000,
          description: 'Album sold over the counter',
          category: 'OTHER',
          transactionDate: new Date().toISOString(),
        }).expect(201);

        expect(response.body.data).toMatchObject({ amount: 1000, type: 'INCOME' });
        createdTransactionId = response.body.data.id;
        expect(createdTransactionId).toBeTruthy();
      });

      it('should refuse booking income here, because it would bypass the paid amount of the booking', async () => {
        const bookingId = await createConfirmedBooking();
        const response = await post('transactions', {
          type: 'INCOME',
          amount: 500,
          description: 'Manual booking payment',
          category: 'BOOKING',
          bookingId,
          transactionDate: new Date().toISOString(),
        }).expect(400);

        expect(JSON.stringify(response.body)).toContain('finance.booking_payment_requires_booking_endpoint');
      });

      it('should fail without authentication', async () => {
        await request(app.getHttpServer())
          .post('/api/v1/transactions')
          .set('Host', tenantHost)
          .send({
            type: 'EXPENSE',
            amount: 500,
            description: 'Unauthorized transaction',
          })
          .expect(401);
      });

      it('should fail with invalid transaction type', async () => {
        await request(app.getHttpServer())
          .post('/api/v1/transactions')
          .set('Host', tenantHost)
          .set('Authorization', `Bearer ${accessToken}`)
          .send({
            type: 'INVALID_TYPE',
            amount: 100,
          })
          .expect(400);
      });
    });

    describe('GET /api/v1/transactions', () => {
      it('should return all transactions', async () => {
        const response = await request(app.getHttpServer())
          .get('/api/v1/transactions')
          .set('Host', tenantHost)
          .set('Authorization', `Bearer ${accessToken}`)
          .expect(200);

        expect(unwrapListData<{ id: string }>(response.body).map(({ id }) => id)).toContain(createdTransactionId);
      });

      it('should filter transactions by type', async () => {
        await post('transactions', {
          type: 'EXPENSE',
          amount: 40,
          category: 'OTHER',
          transactionDate: new Date().toISOString(),
        }).expect(201);

        const response = await request(app.getHttpServer())
          .get('/api/v1/transactions?type=INCOME')
          .set('Host', tenantHost)
          .set('Authorization', `Bearer ${accessToken}`)
          .expect(200);

        const transactions = unwrapListData<{ type: string }>(response.body);
        expect(transactions.length).toBeGreaterThan(0);
        expect(new Set(transactions.map(({ type }) => type))).toEqual(new Set(['INCOME']));
      });
    });

    describe('GET /api/v1/transactions/cursor', () => {
      it('should filter transactions by bookingId', async () => {
        const bookingA = await createConfirmedBooking();
        const bookingB = await createConfirmedBooking();
        await post(`bookings/${bookingA}/payments`, { amount: 111, paymentMethod: 'CASH' }).expect(201);
        await post(`bookings/${bookingB}/payments`, { amount: 222, paymentMethod: 'CASH' }).expect(201);

        const response = await request(app.getHttpServer())
          .get(`/api/v1/transactions/cursor?bookingId=${bookingA}&limit=10`)
          .set('Host', tenantHost)
          .set('Authorization', `Bearer ${accessToken}`)
          .expect(200);

        expect(response.body.data?.data).toHaveLength(1);
        expect(response.body.data.data[0]).toMatchObject({ bookingId: bookingA, amount: 111 });
      });
    });

    describe('GET /api/v1/transactions/:id', () => {
      it('should return a specific transaction', async () => {
        const response = await request(app.getHttpServer())
          .get(`/api/v1/transactions/${createdTransactionId}`)
          .set('Host', tenantHost)
          .set('Authorization', `Bearer ${accessToken}`)
          .expect(200);

        expect(response.body.data.id).toBe(createdTransactionId);
      });

      it('should return 404 for non-existent transaction', async () => {
        await request(app.getHttpServer())
          .get('/api/v1/transactions/ffffffff-ffff-ffff-ffff-ffffffffffff')
          .set('Host', tenantHost)
          .set('Authorization', `Bearer ${accessToken}`)
          .expect(404);
      });
    });

    describe('GET /api/v1/transactions/summary', () => {
      it('should return financial summary (Admin only)', async () => {
        const response = await request(app.getHttpServer())
          .get('/api/v1/transactions/summary')
          .set('Host', tenantHost)
          .set('Authorization', `Bearer ${accessToken}`)
          .expect(200);

        expect(response.body.data).toHaveProperty('totalIncome');
        expect(response.body.data).toHaveProperty('totalExpenses');
        expect(response.body.data).toHaveProperty('netBalance');
      });
    });

    describe('GET /api/v1/analytics/tax-report', () => {
      it('should return VAT/Tax report (Admin only)', async () => {
        const response = await request(app.getHttpServer())
          .get(
            `/api/v1/analytics/tax-report?startDate=${new Date().getFullYear()}-01-01&endDate=${new Date().getFullYear()}-12-31`,
          )
          .set('Host', tenantHost)
          .set('Authorization', `Bearer ${accessToken}`)
          .expect(200);

        expect(response.body.data).toHaveProperty('totalTax');
        expect(response.body.data).toHaveProperty('totalSubTotal');
        expect(response.body.data).toHaveProperty('totalGross');
      });
    });
  });

  // ============ WALLETS TESTS ============
  describe('Wallets', () => {
    describe('GET /api/v1/wallets', () => {
      it('should return all employee wallets (Admin)', async () => {
        const response = await request(app.getHttpServer())
          .get('/api/v1/wallets')
          .set('Host', tenantHost)
          .set('Authorization', `Bearer ${accessToken}`)
          .expect(200);

        expect(unwrapListData(response.body).length).toBeGreaterThan(0);
      });

      it('should fail without authentication', async () => {
        await request(app.getHttpServer()).get('/api/v1/wallets').set('Host', tenantHost).expect(401);
      });
    });
  });
});
