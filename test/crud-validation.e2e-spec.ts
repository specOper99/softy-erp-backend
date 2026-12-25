import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { createE2eApp } from './utils/create-e2e-app';
import { seedTestDatabase } from './utils/seed-data';

describe('CRUD Validation E2E', () => {
  let app: INestApplication;
  let accessToken: string;
  let tenantHost: string;

  beforeAll(async () => {
    app = await createE2eApp();

    const dataSource = app.get(DataSource);
    const seedData = await seedTestDatabase(dataSource);
    tenantHost = `${seedData.tenantSlug}.example.com`;
    const adminEmail = `admin-${seedData.tenantSlug.split('-').pop()}@erp.soft-y.org`;
    const adminPassword = process.env.SEED_ADMIN_PASSWORD || 'P@ssw0rd123!';

    const loginRes = await request(app.getHttpServer()).post('/api/v1/auth/login').set('Host', tenantHost).send({
      email: adminEmail,
      password: adminPassword,
    });

    accessToken = loginRes.body.data.accessToken;
  });

  afterAll(async () => {
    await app.close();
  });

  it('should return 400 Bad Request on missing required fields, not 500', async () => {
    const res = await request(app.getHttpServer())
      .post('/api/v1/clients')
      .set('Host', tenantHost)
      .set('Authorization', `Bearer ${accessToken}`)
      .send({
        email: 'missingname@test.com',
        // missing 'name'
      });

    expect(res.status).toBe(400);
    expect(res.body.statusCode).toBe(400);
    expect(res.body.errors).toBeDefined();
  });

  it('should return 409 Conflict on duplicate unique fields (category name), not 500', async () => {
    const create = () =>
      request(app.getHttpServer())
        .post('/api/v1/finance/categories')
        .set('Host', tenantHost)
        .set('Authorization', `Bearer ${accessToken}`)
        .send({ name: 'Drone hire', applicableType: 'EXPENSE' });

    // At once, so that some of them get past the service's own check and meet the unique index.
    const responses = await Promise.all(Array.from({ length: 5 }, () => create()));
    expect(responses.map(({ status }) => status).sort()).toEqual([201, 409, 409, 409, 409]);

    const res = await create();
    expect(res.status).toBe(409);
    expect(res.body.statusCode).toBe(409);
    expect(res.body.code).toBe('finance.category_name_already_exists');
  });
});
