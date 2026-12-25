import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { EmployeeWallet } from '../src/modules/finance/domain/entities/employee-wallet.entity';
import { Profile } from '../src/modules/hr/domain/entities/profile.entity';
import { MockPaymentGatewayService, PAYMENT_GATEWAY } from '../src/modules/hr/application/payment-gateway.service';
import { User } from '../src/modules/users/domain/entities/user.entity';
import { Role } from '../src/modules/users/domain/enums/role.enum';
import { createE2eApp } from './utils/create-e2e-app';
import { seedTestDatabase } from './utils/seed-data';
import { TEST_SECRETS } from './secrets';

describe('Payroll Load E2E Tests', () => {
  let app: INestApplication;
  let accessToken: string;
  let tenantId: string;
  let dataSource: DataSource;

  beforeAll(async () => {
    // Increase timeout for this setup as it might take a while to seed
    jest.setTimeout(60000);

    const deterministicGateway = {
      triggerPayout: jest.fn().mockResolvedValue({
        success: true,
        transactionReference: 'MOCK_TXN_REF',
      }),
      checkPayoutStatus: jest.fn().mockResolvedValue({
        status: 'COMPLETED',
        transactionReference: 'MOCK_TXN_REF',
      }),
    };

    app = await createE2eApp((builder) =>
      builder
        .overrideProvider(MockPaymentGatewayService)
        .useValue(deterministicGateway)
        .overrideProvider(PAYMENT_GATEWAY)
        .useValue(deterministicGateway),
    );

    dataSource = app.get(DataSource);
    const seedData = await seedTestDatabase(dataSource);
    tenantId = seedData.tenantId;
    const tenantHost = `${seedData.tenantId}.example.com`;

    // Login as admin
    const loginResponse = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .set('Host', tenantHost)
      .send({
        email: seedData.admin.email,
        password: process.env.SEED_ADMIN_PASSWORD || TEST_SECRETS.SEED_FALLBACK,
      });

    accessToken = loginResponse.body.data.accessToken;
  });

  afterAll(async () => {
    await app.close();
  });

  it('should run payroll in batches for > 100 employees', async () => {
    // 1. Seed 110 users (Batch size is 100)
    const userCount = 110;
    const userRepo = dataSource.getRepository(User);
    const profileRepo = dataSource.getRepository(Profile);
    const walletRepo = dataSource.getRepository(EmployeeWallet);

    const usersToCreate = [];
    const profilesToCreate = [];
    const walletsToCreate = [];

    // Create users first
    for (let i = 0; i < userCount; i++) {
      const user = userRepo.create({
        email: `payroll-test-user-${i}-${Date.now()}@test.com`,
        passwordHash: 'hash',
        role: Role.FIELD_STAFF,
        tenantId,
        isActive: true,
      });
      usersToCreate.push(user);
    }
    const savedUsers = await userRepo.save(usersToCreate);

    // Create profiles and wallets
    for (let i = 0; i < savedUsers.length; i++) {
      const user = savedUsers[i]!;
      profilesToCreate.push(
        profileRepo.create({
          userId: user.id,
          firstName: `User${i}`,
          lastName: 'Test',
          baseSalary: 1000,
          tenantId,
          hireDate: new Date(),
        }),
      );

      walletsToCreate.push(
        walletRepo.create({
          userId: user.id,
          tenantId,
          pendingBalance: 0,
          payableBalance: 500, // Commission
        }),
      );
    }

    await profileRepo.save(profilesToCreate);
    await walletRepo.save(walletsToCreate);

    // 2. Run Payroll
    const payrollRes = await request(app.getHttpServer())
      .post('/api/v1/hr/payroll/run')
      .set('Authorization', `Bearer ${accessToken}`)
      .expect(201);

    // 3. Verify
    const data = payrollRes.body.data;
    // The 110 users created here at 1000 + 500, and the seeded staff member's 2000 salary.
    expect(data).toMatchObject({ totalEmployees: userCount + 1, totalPayout: userCount * 1500 + 2000 });

    // Call DB directly to check correct state
    const wallets = await walletRepo.find({ where: { tenantId } });
    const outstandingBalances = wallets.filter((w) => Number(w.payableBalance) > 0);
    expect(outstandingBalances.length).toBe(0);
  }, 120000); // Long timeout for bulk ops
});
