import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { createE2eApp } from './utils/create-e2e-app';
import { unwrapListData } from './utils/e2e-response';
import { seedTestDatabase } from './utils/seed-data';
import { TEST_SECRETS } from './secrets';

describe('Catalog Module E2E Tests', () => {
  let app: INestApplication;
  let accessToken: string;
  let createdPackageId: string;
  let tenantHost: string;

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

    // Login as admin to get access token
    const loginResponse = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .set('Host', tenantHost)
      .send({
        email: seedData.admin.email,
        password: adminPassword || TEST_SECRETS.SEED_FALLBACK,
      });

    accessToken = loginResponse.body.data?.accessToken;
  });

  afterAll(async () => {
    await app.close();
  });

  // ============ SERVICE PACKAGES TESTS ============
  describe('Service Packages', () => {
    describe('POST /api/v1/packages', () => {
      it('should create a service package (Admin)', async () => {
        const response = await request(app.getHttpServer())
          .post('/api/v1/packages')
          .set('Host', tenantHost)
          .set('Authorization', `Bearer ${accessToken}`)
          .send({
            name: 'Wedding Photography Package',
            description: 'Full day wedding coverage',
            price: 2500,
          });

        expect(response.status).toBe(201);

        expect(response.body.data).toHaveProperty('id');
        expect(response.body.data.name).toBe('Wedding Photography Package');
        createdPackageId = response.body.data.id;
      });

      it('should fail without authentication', async () => {
        await request(app.getHttpServer())
          .post('/api/v1/packages')
          .set('Host', tenantHost)
          .send({
            name: 'Unauthorized Package',
            price: 100,
          })
          .expect(401);
      });

      it('should fail with invalid data', async () => {
        await request(app.getHttpServer())
          .post('/api/v1/packages')
          .set('Host', tenantHost)
          .set('Authorization', `Bearer ${accessToken}`)
          .send({
            // Missing required 'name' field
            price: 'not-a-number',
          })
          .expect(400);
      });
    });

    describe('GET /api/v1/packages', () => {
      it('should return all service packages', async () => {
        const response = await request(app.getHttpServer())
          .get('/api/v1/packages')
          .set('Host', tenantHost)
          .set('Authorization', `Bearer ${accessToken}`)
          .expect(200);

        const packages = unwrapListData<{ id: string }>(response.body);
        expect(packages).toBeInstanceOf(Array);
        expect(packages.length).toBeGreaterThan(0);
      });
    });

    describe('GET /api/v1/packages/:id', () => {
      it('should return a specific package', async () => {
        const response = await request(app.getHttpServer())
          .get(`/api/v1/packages/${createdPackageId}`)
          .set('Host', tenantHost)
          .set('Authorization', `Bearer ${accessToken}`)
          .expect(200);

        expect(response.body.data.id).toBe(createdPackageId);
        expect(response.body.data.name).toBe('Wedding Photography Package');
      });

      it('should return 404 for non-existent package', async () => {
        await request(app.getHttpServer())
          .get('/api/v1/packages/00000000-0000-0000-0000-000000000000')
          .set('Host', tenantHost)
          .set('Authorization', `Bearer ${accessToken}`)
          .expect(404);
      });
    });

    describe('PATCH /api/v1/packages/:id', () => {
      it('should update a package', async () => {
        const response = await request(app.getHttpServer())
          .patch(`/api/v1/packages/${createdPackageId}`)
          .set('Host', tenantHost)
          .set('Authorization', `Bearer ${accessToken}`)
          .send({
            price: 3000,
            description: 'Updated full day coverage',
          })
          .expect(200);

        expect(response.body.data.price).toBe(3000);
        expect(response.body.data.description).toBe('Updated full day coverage');
      });
    });

    describe('DELETE /api/v1/packages/:id', () => {
      it('should delete a package (Admin only)', async () => {
        // First create a package to delete
        const createResponse = await request(app.getHttpServer())
          .post('/api/v1/packages')
          .set('Host', tenantHost)
          .set('Authorization', `Bearer ${accessToken}`)
          .send({
            name: 'Package To Delete',
            price: 150,
          });

        const packageIdToDelete = createResponse.body.data.id;

        await request(app.getHttpServer())
          .delete(`/api/v1/packages/${packageIdToDelete}`)
          .set('Host', tenantHost)
          .set('Authorization', `Bearer ${accessToken}`)
          .expect(200);

        // Verify it's deleted
        await request(app.getHttpServer())
          .get(`/api/v1/packages/${packageIdToDelete}`)
          .set('Host', tenantHost)
          .set('Authorization', `Bearer ${accessToken}`)
          .expect(404);
      });
    });
  });
});
