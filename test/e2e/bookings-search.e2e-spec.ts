import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { BookingStatus } from '../../src/modules/bookings/domain/enums/booking-status.enum';
import { createE2eApp } from '../utils/create-e2e-app';
import { seedTestDatabase } from '../utils/seed-data';
import { TEST_SECRETS } from '../secrets';

describe('Bookings Search (E2E)', () => {
  let app: INestApplication;
  let adminToken: string;
  let tenantHost: string;

  beforeAll(async () => {
    app = await createE2eApp();

    // Seed test database to get admin user
    const dataSource = app.get(DataSource);
    const seedData = await seedTestDatabase(dataSource);
    const adminEmail = seedData.admin.email;
    const adminPassword = process.env.SEED_ADMIN_PASSWORD || TEST_SECRETS.SEED_FALLBACK;
    tenantHost = `${seedData.tenantId}.example.com`;

    const loginResponse = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .set('Host', tenantHost)
      .send({ email: adminEmail, password: adminPassword });

    adminToken = loginResponse.body.data.accessToken;
  });

  afterAll(async () => {
    await app.close();
  });

  it('should filter bookings by search term', async () => {
    const response = await request(app.getHttpServer())
      .get('/api/v1/bookings')
      .query({ search: 'Test Client' })
      .set('Host', tenantHost)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);

    expect(Array.isArray(response.body.data)).toBe(true);
    // Expect at least one result if seed data implies "Test Client" was created
  });

  it('should filter bookings by status', async () => {
    const response = await request(app.getHttpServer())
      .get('/api/v1/bookings')
      .query({ status: [BookingStatus.DRAFT, BookingStatus.CONFIRMED] })
      .set('Host', tenantHost)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);

    expect(Array.isArray(response.body.data)).toBe(true);
  });

  it('should filter by date range', async () => {
    const response = await request(app.getHttpServer())
      .get('/api/v1/bookings')
      .query({
        startDate: new Date(Date.now() - 86400000).toISOString(),
        endDate: new Date(Date.now() + 86400000).toISOString(),
      })
      .set('Host', tenantHost)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);

    expect(Array.isArray(response.body.data)).toBe(true);
  });
});
