import type { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { randomUUID } from 'node:crypto';
import type { DataSource } from 'typeorm';
import { PasswordHashService } from '../../common/services/password-hash.service';
import { PlatformAuthService } from './application/platform-auth.service';
import { PlatformRefreshToken } from './domain/entities/platform-refresh-token.entity';
import { PlatformUser } from './domain/entities/platform-user.entity';
import { PlatformRole } from './domain/enums/platform-role.enum';
import { createTestDataSource } from '../../../test/utils/create-test-datasource';

describe('Platform login lockout counter (real database)', () => {
  let dataSource: DataSource;
  let service: PlatformAuthService;
  const hasher = new PasswordHashService();

  beforeAll(async () => {
    dataSource = await createTestDataSource().initialize();
    service = new PlatformAuthService(
      dataSource.getRepository(PlatformUser),
      dataSource.getRepository(PlatformRefreshToken),
      new JwtService({}),
      {
        get: (_key: string, fallback: unknown) => fallback,
        getOrThrow: () => 'x'.repeat(40),
      } as unknown as ConfigService,
      hasher,
      {} as never,
    );
  });

  afterAll(async () => dataSource?.destroy());

  const createAdmin = async (state: Partial<PlatformUser> = {}): Promise<PlatformUser> =>
    dataSource.getRepository(PlatformUser).save({
      email: `${randomUUID()}@platform.test`,
      fullName: 'Admin',
      passwordHash: await hasher.hash('Password123!'),
      role: PlatformRole.SUPER_ADMIN,
      status: 'active',
      ...state,
    });
  const reload = (id: string) => dataSource.getRepository(PlatformUser).findOneByOrFail({ id });

  it('counts every one of several parallel wrong guesses', async () => {
    const admin = await createAdmin();
    await Promise.allSettled(Array.from({ length: 5 }, () => service.login(admin.email, 'wrong')));
    const after = await reload(admin.id);
    expect(after.failedLoginAttempts).toBe(5);
    expect(after.lockedUntil!.getTime()).toBeGreaterThan(Date.now());
  });

  it('starts a fresh count after a lock has expired', async () => {
    const admin = await createAdmin({ failedLoginAttempts: 5, lockedUntil: new Date(Date.now() - 1000) });
    await expect(service.login(admin.email, 'typo')).rejects.toMatchObject({ status: 401 });
    const after = await reload(admin.id);
    expect(after.failedLoginAttempts).toBe(1);
    expect(after.lockedUntil).toBeNull();
  });
});
