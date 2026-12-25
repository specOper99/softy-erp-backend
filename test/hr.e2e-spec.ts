import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { Profile } from '../src/modules/hr/domain/entities/profile.entity';
import { createE2eApp } from './utils/create-e2e-app';
import { unwrapListData } from './utils/e2e-response';
import { seedTestDatabase } from './utils/seed-data';
import { TEST_SECRETS } from './secrets';

describe('HR Module E2E Tests', () => {
  let app: INestApplication;
  let accessToken: string;
  let tenantId: string;
  let createdProfileId: string;
  let testUserId: string;
  let tenantHost: string;

  beforeAll(async () => {
    const adminPassword = process.env.SEED_ADMIN_PASSWORD || TEST_SECRETS.SEED_FALLBACK;

    app = await createE2eApp();

    const dataSource = app.get(DataSource);
    const seedData = await seedTestDatabase(dataSource);
    tenantId = seedData.tenantId;
    tenantHost = `${seedData.tenantId}.example.com`;

    // Find the profile created for staff in seeder
    const profileRepo = dataSource.getRepository(Profile);
    const staffProfile = await profileRepo.findOne({
      where: { userId: seedData.staff.id },
    });
    if (!staffProfile) throw new Error('The seeder created no staff profile');
    createdProfileId = staffProfile.id;
    testUserId = seedData.admin.id;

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

  describe('Employee Profiles', () => {
    describe('POST /api/v1/hr/profiles', () => {
      it('should fail if profile already exists for user (Admin)', async () => {
        // Create a dedicated user for this test to avoid conflicts with seeded data
        const userRepo = app.get(DataSource).getRepository('User');
        const newUser = await userRepo.save({
          email: `profile-test-${Date.now()}@erp.soft-y.org`,
          passwordHash: 'hash',
          role: 'ADMIN',
          isActive: true,
          tenantId,
        });
        const currentTestUserId = newUser.id;

        await request(app.getHttpServer())
          .post('/api/v1/hr/profiles')
          .set('Host', tenantHost)
          .set('Authorization', `Bearer ${accessToken}`)
          .send({
            userId: currentTestUserId,
            baseSalary: 7000,
          })
          .expect(201);

        await request(app.getHttpServer())
          .post('/api/v1/hr/profiles')
          .set('Host', tenantHost)
          .set('Authorization', `Bearer ${accessToken}`)
          .send({
            userId: currentTestUserId,
            baseSalary: 7000,
          })
          .expect(409);
      });

      it('should fail without authentication', async () => {
        await request(app.getHttpServer())
          .post('/api/v1/hr/profiles')
          .set('Host', tenantHost)
          .send({
            userId: testUserId,
            baseSalary: 3000,
          })
          .expect(401);
      });
    });

    describe('GET /api/v1/hr/profiles', () => {
      it('should return all profiles', async () => {
        const response = await request(app.getHttpServer())
          .get('/api/v1/hr/profiles')
          .set('Host', tenantHost)
          .set('Authorization', `Bearer ${accessToken}`)
          .expect(200);

        expect(unwrapListData<{ id: string }>(response.body).map(({ id }) => id)).toContain(createdProfileId);
      });
    });

    describe('GET /api/v1/hr/profiles/:id', () => {
      it('should return a specific profile', async () => {
        const response = await request(app.getHttpServer())
          .get(`/api/v1/hr/profiles/${createdProfileId}`)
          .set('Host', tenantHost)
          .set('Authorization', `Bearer ${accessToken}`)
          .expect(200);

        expect(response.body.data.id).toBe(createdProfileId);
      });
    });

    describe('PATCH /api/v1/hr/profiles/:id', () => {
      it('should update a profile', async () => {
        const response = await request(app.getHttpServer())
          .patch(`/api/v1/hr/profiles/${createdProfileId}`)
          .set('Host', tenantHost)
          .set('Authorization', `Bearer ${accessToken}`)
          .send({
            baseSalary: 6000,
          })
          .expect(200);

        expect(response.body.data.baseSalary).toBe(6000);
      });
    });
  });

  describe('Payroll', () => {
    describe('POST /api/v1/hr/payroll/run', () => {
      it('should run payroll (Admin only)', async () => {
        const response = await request(app.getHttpServer())
          .post('/api/v1/hr/payroll/run')
          .set('Host', tenantHost)
          .set('Authorization', `Bearer ${accessToken}`)
          .expect(201);

        // Salaries: 6000 for the staff member updated above, 7000 for the user created above.
        // The expense is posted when each payout completes (workflows.e2e-spec.ts).
        expect(response.body.data).toMatchObject({ totalPayout: 13000, transactionIds: [] });
      });
    });
  });
});
