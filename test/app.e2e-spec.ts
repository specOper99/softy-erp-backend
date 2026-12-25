import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { createE2eApp } from './utils/create-e2e-app';
import { seedTestDatabase } from './utils/seed-data';

describe('AppController (e2e)', () => {
  let app: INestApplication;
  let tenantHost: string;
  let adminEmail: string;

  beforeEach(async () => {
    app = await createE2eApp();

    // Seed and get Tenant ID
    const dataSource = app.get(DataSource);
    const seedData = await seedTestDatabase(dataSource);
    tenantHost = `${seedData.tenantId}.example.com`;
    adminEmail = `admin-${seedData.tenantSlug.split('-').pop()}@erp.soft-y.org`;
  });

  afterEach(async () => {
    if (app) {
      await app.close();
    }
  });

  it('/auth/login (POST) - should return 401 for invalid credentials', () => {
    return request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .set('Host', tenantHost)
      .send({ email: adminEmail, password: 'wrongpassword' })
      .expect(401);
  });

  it('/packages (GET) - should return 401 without auth', () => {
    return request(app.getHttpServer()).get('/api/v1/packages').set('Host', tenantHost).expect(401);
  });
});
