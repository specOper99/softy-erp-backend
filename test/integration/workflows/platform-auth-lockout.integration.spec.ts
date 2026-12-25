import { ConfigService } from '@nestjs/config';
import { JwtModule, JwtService } from '@nestjs/jwt';
import type { TestingModule } from '@nestjs/testing';
import { Test } from '@nestjs/testing';
import { getRepositoryToken, TypeOrmModule } from '@nestjs/typeorm';
import type { DataSource } from 'typeorm';
import { randomUUID } from 'node:crypto';
import { UnauthorizedException } from '@nestjs/common';
import { PasswordHashService } from '../../../src/common/services/password-hash.service';
import { PlatformAuthService } from '../../../src/modules/platform/application/platform-auth.service';
import { MFAService } from '../../../src/modules/platform/application/mfa.service';
import { PlatformUser } from '../../../src/modules/platform/infrastructure/persistence/platform-user.entity';
import { PlatformRefreshToken } from '../../../src/modules/platform/infrastructure/persistence/platform-refresh-token.entity';
import { PlatformRole } from '../../../src/modules/platform/domain/enums/platform-role.enum';
import { createTestDataSource } from '../../utils/create-test-datasource';

/**
 * Regression test for the platform superadmin login lockout gap:
 * `PlatformAuthService.login()`/`verifyMfaLogin()` previously never read or
 * updated `failedLoginAttempts`/`lockedUntil` on `PlatformUser`, leaving
 * per-IP throttling (5/min) as the only brute-force defense.
 */
describe('Platform Auth Lockout Integration', () => {
  let module: TestingModule;
  let service: PlatformAuthService;
  let dataSource: DataSource;
  let platformUserRepository: ReturnType<DataSource['getRepository']>;
  let passwordHashService: PasswordHashService;

  const PASSWORD = 'Password123!';
  const MAX_ATTEMPTS = 3;
  const LOCKOUT_SECONDS = 2;

  beforeAll(async () => {
    const dbConfig = globalThis.__DB_CONFIG__!;
    dataSource = await createTestDataSource().initialize();

    platformUserRepository = dataSource.getRepository(PlatformUser);
    passwordHashService = new PasswordHashService();

    module = await Test.createTestingModule({
      imports: [
        TypeOrmModule.forRoot({
          type: 'postgres',
          host: dbConfig.host,
          port: dbConfig.port,
          username: dbConfig.username,
          password: dbConfig.password,
          database: dbConfig.database,
          entities: [__dirname + '/../../../src/**/*.entity.ts'],
          synchronize: false,
        }),
        JwtModule.register({ secret: 'unused-default-secret' }),
      ],
      providers: [
        PlatformAuthService,
        MFAService,
        { provide: PasswordHashService, useValue: passwordHashService },
        { provide: getRepositoryToken(PlatformUser), useValue: platformUserRepository },
        {
          provide: getRepositoryToken(PlatformRefreshToken),
          useValue: dataSource.getRepository(PlatformRefreshToken),
        },
        {
          provide: ConfigService,
          useValue: {
            get: (key: string, defaultVal?: unknown) => {
              if (key === 'LOCKOUT_MAX_ATTEMPTS') return MAX_ATTEMPTS;
              if (key === 'LOCKOUT_DURATION_SECONDS') return LOCKOUT_SECONDS;
              if (key === 'JWT_ACCESS_EXPIRES_SECONDS') return 900;
              if (key === 'JWT_REFRESH_EXPIRES_DAYS') return 7;
              return defaultVal;
            },
            getOrThrow: (key: string) => {
              if (key === 'PLATFORM_JWT_SECRET') return 'platform-jwt-secret-minimum-32-chars';
              throw new Error(`Unexpected config key requested in test: ${key}`);
            },
          },
        },
      ],
    })
      .overrideProvider(JwtService)
      .useValue(new JwtService({}))
      .compile();

    service = module.get(PlatformAuthService);
  });

  afterAll(async () => {
    await module?.close();
    await dataSource.destroy();
  });

  async function createPlatformUser(email: string): Promise<PlatformUser> {
    const passwordHash = await passwordHashService.hash(PASSWORD);
    const user = platformUserRepository.create({
      email,
      fullName: 'Platform Admin',
      passwordHash,
      role: PlatformRole.SUPER_ADMIN,
      status: 'active',
    });
    return platformUserRepository.save(user) as unknown as Promise<PlatformUser>;
  }

  beforeEach(async () => {
    await dataSource.query('TRUNCATE TABLE platform_refresh_tokens, platform_users RESTART IDENTITY CASCADE');
  });

  it('increments failedLoginAttempts on each wrong-password login', async () => {
    const email = `lockout-${randomUUID()}@platform.test`;
    const user = await createPlatformUser(email);

    await expect(service.login(email, 'wrong-password')).rejects.toThrow(UnauthorizedException);

    const afterOne = await platformUserRepository.findOne({ where: { id: user.id } });
    expect(afterOne?.failedLoginAttempts).toBe(1);
    expect(afterOne?.lockedUntil).toBeNull();

    await expect(service.login(email, 'wrong-password')).rejects.toThrow(UnauthorizedException);

    const afterTwo = await platformUserRepository.findOne({ where: { id: user.id } });
    expect(afterTwo?.failedLoginAttempts).toBe(2);
    expect(afterTwo?.lockedUntil).toBeNull();
  });

  it('locks the account after the configured max attempts, rejects the correct password while locked, and unlocks after expiry', async () => {
    const email = `lockout-${randomUUID()}@platform.test`;
    await createPlatformUser(email);

    for (let i = 0; i < MAX_ATTEMPTS; i++) {
      await expect(service.login(email, 'wrong-password')).rejects.toThrow(UnauthorizedException);
    }

    const locked = await platformUserRepository.findOne({ where: { email } });
    expect(locked?.failedLoginAttempts).toBe(MAX_ATTEMPTS);
    expect(locked?.lockedUntil).not.toBeNull();
    expect(locked!.lockedUntil!.getTime()).toBeGreaterThan(Date.now());

    // Correct password is still rejected while the account is locked out.
    try {
      await service.login(email, PASSWORD);
      fail('expected account_locked_seconds');
    } catch (e) {
      expect(e).toBeInstanceOf(UnauthorizedException);
      expect((e as UnauthorizedException).getResponse()).toMatchObject({
        code: 'auth.account_locked_seconds',
      });
    }

    // Wait for the lockout window to expire.
    await new Promise((resolve) => setTimeout(resolve, (LOCKOUT_SECONDS + 1) * 1000));

    const result = await service.login(email, PASSWORD);
    expect(result.accessToken).toBeTruthy();

    const cleared = await platformUserRepository.findOne({ where: { email } });
    expect(cleared?.failedLoginAttempts).toBe(0);
    expect(cleared?.lockedUntil).toBeNull();
  });

  it('clears failedLoginAttempts after a successful login', async () => {
    const email = `lockout-${randomUUID()}@platform.test`;
    const user = await createPlatformUser(email);

    await expect(service.login(email, 'wrong-password')).rejects.toThrow(UnauthorizedException);
    const midway = await platformUserRepository.findOne({ where: { id: user.id } });
    expect(midway?.failedLoginAttempts).toBe(1);

    const result = await service.login(email, PASSWORD);
    expect(result.accessToken).toBeTruthy();

    const afterSuccess = await platformUserRepository.findOne({ where: { id: user.id } });
    expect(afterSuccess?.failedLoginAttempts).toBe(0);
    expect(afterSuccess?.lockedUntil).toBeNull();
  });
});
