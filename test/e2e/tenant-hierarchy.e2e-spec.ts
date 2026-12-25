import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { PasswordHashService } from '../../src/common/services/password-hash.service';
import { Tenant } from '../../src/modules/tenants/domain/entities/tenant.entity';
import { Role } from '../../src/modules/users/domain/enums/role.enum';
import { createE2eApp } from '../utils/create-e2e-app';
import { seedTestDatabase } from '../utils/seed-data';
import { TEST_SECRETS } from '../secrets';

// ... existing imports ...

// ... inside beforeEach ...

describe('Tenant Hierarchy & Quotas (e2e)', () => {
  let app: INestApplication;
  let dataSource: DataSource;
  let parentTenant: Tenant;
  let childTenant: Tenant;
  let adminToken: string;
  let tenantHost: string;

  beforeAll(async () => {
    app = await createE2eApp();
    dataSource = app.get(DataSource);
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    // Seed test database to get admin user
    const seedData = await seedTestDatabase(dataSource);
    parentTenant = (await dataSource.getRepository(Tenant).findOne({
      where: { id: seedData.tenantId },
    })) as Tenant;

    // Seed Child Tenant
    childTenant = await dataSource.getRepository(Tenant).save({
      name: 'Child Branch',
      slug: `child-branch-${Date.now()}`,
      parent: parentTenant,
      quotas: { max_users: 1 }, // Strict quota
    });

    // Create an admin user for child tenant
    const UserRepository = dataSource.getRepository('User');
    const passwordHashService = new PasswordHashService();
    const password = process.env.SEED_ADMIN_PASSWORD || TEST_SECRETS.SEED_FALLBACK;
    const passwordHash = await passwordHashService.hash(password);

    const childAdmin = await UserRepository.save({
      firstName: 'Child',
      lastName: 'Admin',
      email: `child-admin-${Date.now()}@example.com`,
      passwordHash,
      role: Role.ADMIN,
      tenantId: childTenant.id,
      isActive: true,
    });

    // Login to get token
    tenantHost = `${childTenant.slug}.example.com`;
    const loginResponse = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .set('Host', tenantHost)
      .send({
        email: childAdmin.email,
        password: password,
      })
      .expect(200);

    adminToken = loginResponse.body.data.accessToken;
  });

  it('should enforce max_users quota', async () => {
    // Current usage is 1 (the admin user itself)
    // Quota is 1.
    // Creating another user should fail.

    const refused = await request(app.getHttpServer())
      .post('/api/v1/users')
      .set('Host', tenantHost)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        email: 'new@child.com',
        password: TEST_SECRETS.PASSWORD,
        role: Role.FIELD_STAFF,
      })
      .expect(403);
    expect(refused.body.code).toBe('tenants.quota_exceeded');
  });

  it('should allow user creation if quota is increased', async () => {
    childTenant.quotas = { max_users: 5 };
    await dataSource.getRepository(Tenant).save(childTenant);

    await request(app.getHttpServer())
      .post('/api/v1/users')
      .set('Host', tenantHost)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        email: `new2-${Date.now()}@child.com`,
        password: TEST_SECRETS.PASSWORD,
        role: Role.FIELD_STAFF,
      })
      .expect(201);
  });

  it('should verify parent-child relationship via DB', async () => {
    const fetchedChild = await dataSource.getRepository(Tenant).findOne({
      where: { id: childTenant.id },
      relations: ['parent'],
    });

    expect(fetchedChild!.parent.id).toEqual(parentTenant.id);
  });
});
