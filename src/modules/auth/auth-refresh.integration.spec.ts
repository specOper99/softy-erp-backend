import type { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { randomUUID } from 'node:crypto';
import type { DataSource } from 'typeorm';
import { PasswordHashService } from '../../common/services/password-hash.service';
import { PlatformAuthService } from '../platform/application/platform-auth.service';
import { PlatformRole } from '../platform/domain/enums/platform-role.enum';
import { PlatformRefreshToken } from '../platform/domain/entities/platform-refresh-token.entity';
import { PlatformUser } from '../platform/domain/entities/platform-user.entity';
import { Tenant } from '../tenants/domain/entities/tenant.entity';
import { User } from '../users/domain/entities/user.entity';
import { Role } from '../users/domain/enums/role.enum';
import { AuthService } from './application/auth.service';
import { hashRefreshToken } from './application/refresh-token-rotation';
import { TokenService } from './application/token.service';
import { RefreshToken } from './domain/entities/refresh-token.entity';
import { createTestDataSource } from '../../../test/utils/create-test-datasource';

const SECRET = 'integration-test-signing-secret-0123456789';
const DAY_MS = 24 * 60 * 60 * 1000;

describe('Refresh token rotation (real database)', () => {
  let dataSource: DataSource;

  beforeAll(async () => {
    dataSource = await createTestDataSource().initialize();
  });

  afterAll(async () => dataSource?.destroy());

  interface Session {
    signIn: () => Promise<string>;
    refresh: (token: string) => Promise<{ refreshToken: string }>;
    ageRotations: (ms: number) => Promise<void>;
    isLive: (token: string) => Promise<boolean>;
    signOut: (token: string) => Promise<void>;
  }

  const createStudioSession = async (): Promise<
    Session & { service: AuthService; tokens: TokenService; user: User }
  > => {
    const config = {
      get: (key: string, fallback?: unknown) => (key === 'auth.jwtSecret' ? SECRET : fallback),
    } as unknown as ConfigService;
    const repository = dataSource.getRepository(RefreshToken);
    const tokens = new TokenService(new JwtService({ secret: SECRET }), config, repository);
    const unused = {} as never;
    const service = new AuthService(
      unused, unused, tokens, unused, unused, unused, unused, unused, dataSource, unused, unused, unused, unused,
    ); // prettier-ignore
    const suffix = randomUUID();
    const tenant = await dataSource.getRepository(Tenant).save({ name: `Studio ${suffix}`, slug: `studio-${suffix}` });
    const user = await dataSource.getRepository(User).save({
      email: `${suffix}@studio.test`,
      passwordHash: 'x',
      role: Role.ADMIN,
      tenantId: tenant.id,
      isActive: true,
    });
    return {
      service,
      tokens,
      user,
      signIn: async () =>
        (await tokens.generateTokens(user, { userAgent: 'Firefox', ipAddress: '203.0.113.1' })).refreshToken!,
      refresh: (token) => service.refreshTokens(token),
      ageRotations: async (ms) => {
        await repository
          .createQueryBuilder()
          .update()
          .set({ lastUsedAt: new Date(Date.now() - ms) })
          .where('user_id = :id AND last_used_at IS NOT NULL', { id: user.id })
          .execute();
      },
      isLive: async (token) => (await repository.findOneByOrFail({ tokenHash: tokens.hashToken(token) })).isValid(),
      signOut: (token) => tokens.revokeToken(tokens.hashToken(token), user.id),
    };
  };

  const createPlatformSession = async (): Promise<Session> => {
    const config = {
      get: (_key: string, fallback?: unknown) => fallback,
      getOrThrow: () => SECRET,
    } as unknown as ConfigService;
    const repository = dataSource.getRepository(PlatformRefreshToken);
    const hasher = new PasswordHashService();
    const service = new PlatformAuthService(
      dataSource.getRepository(PlatformUser),
      repository,
      new JwtService({}),
      config,
      hasher,
      {} as never,
    );
    const email = `${randomUUID()}@platform.test`;
    const user = await dataSource.getRepository(PlatformUser).save({
      email,
      fullName: 'Platform Admin',
      passwordHash: await hasher.hash('Password123!'),
      role: PlatformRole.SUPER_ADMIN,
      status: 'active',
    });
    return {
      signIn: async () => (await service.login(email, 'Password123!')).refreshToken!,
      refresh: (token) => service.refreshTokens(token),
      ageRotations: async (ms) => {
        await repository
          .createQueryBuilder()
          .update()
          .set({ lastUsedAt: new Date(Date.now() - ms) })
          .where('user_id = :id AND last_used_at IS NOT NULL', { id: user.id })
          .execute();
      },
      isLive: async (token) => (await repository.findOneByOrFail({ tokenHash: hashRefreshToken(token) })).isValid(),
      signOut: (token) => service.logout(token, user.id),
    };
  };

  describe.each([
    ['studio', createStudioSession as () => Promise<Session>],
    ['platform', createPlatformSession],
  ])('%s sessions', (_name, create) => {
    let session: Session;
    beforeEach(async () => {
      session = await create();
    });

    it('gives parallel refreshes of one token the same new token', async () => {
      const token = await session.signIn();
      const results = await Promise.all(Array.from({ length: 5 }, () => session.refresh(token)));
      expect(new Set(results.map((result) => result.refreshToken)).size).toBe(1);
      await expect(session.isLive(results[0]!.refreshToken)).resolves.toBe(true);
    });

    it('repeats the answer when the response was lost and the client retries', async () => {
      const token = await session.signIn();
      const lost = await session.refresh(token);
      await session.ageRotations(20_000);
      const retried = await session.refresh(token);
      expect(retried.refreshToken).toBe(lost.refreshToken);
      await expect(session.refresh(retried.refreshToken)).resolves.toBeDefined();
    });

    it('answers a very late request with the live token, not with one already exchanged', async () => {
      const first = await session.signIn();
      const second = await session.refresh(first);
      const third = await session.refresh(second.refreshToken);
      await expect(session.refresh(first)).resolves.toMatchObject({ refreshToken: third.refreshToken });
    });

    it('revokes the family durably when an old token is reused, and leaves other sessions alone', async () => {
      const stolen = await session.signIn();
      const otherDevice = await session.signIn();
      const current = await session.refresh((await session.refresh(stolen)).refreshToken);
      await session.ageRotations(10 * 60_000);

      await expect(session.refresh(stolen)).rejects.toMatchObject({ status: 401 });

      await expect(session.isLive(current.refreshToken)).resolves.toBe(false);
      await expect(session.isLive(otherDevice)).resolves.toBe(true);
    });

    it('does not treat a signed-out token as theft', async () => {
      const signedOut = await session.signIn();
      const otherDevice = await session.signIn();
      await session.signOut(signedOut);
      await expect(session.refresh(signedOut)).rejects.toMatchObject({ status: 401 });
      await expect(session.isLive(otherDevice)).resolves.toBe(true);
    });

    it('does not revive a session signed out within the grace period', async () => {
      const token = await session.signIn();
      const { refreshToken } = await session.refresh(token);
      await session.signOut(refreshToken);
      await expect(session.refresh(token)).rejects.toMatchObject({ status: 401 });
    });
  });

  it('revokes every session when the reused token was rotated before successors were derived', async () => {
    const session = await createStudioSession();
    const old = await session.signIn();
    const live = await session.signIn();
    await dataSource
      .getRepository(RefreshToken)
      .update(
        { tokenHash: session.tokens.hashToken(old) },
        { isRevoked: true, lastUsedAt: new Date(Date.now() - DAY_MS) },
      );
    await expect(session.refresh(old)).rejects.toMatchObject({ status: 401 });
    await expect(session.isLive(live)).resolves.toBe(false);
  });

  it('keeps the 30-day lifetime of a remember-me session', async () => {
    const session = await createStudioSession();
    const { refreshToken } = await session.tokens.generateTokens(session.user, undefined, true);
    const next = await session.refresh(refreshToken!);
    const stored = await dataSource
      .getRepository(RefreshToken)
      .findOneByOrFail({ tokenHash: session.tokens.hashToken(next.refreshToken) });
    expect(stored.expiresAt.getTime() - Date.now()).toBeGreaterThan(29 * DAY_MS);
  });

  it('refuses a deactivated user without consuming the token', async () => {
    const session = await createStudioSession();
    const token = await session.signIn();
    await dataSource.getRepository(User).update(session.user.id, { isActive: false });
    await expect(session.refresh(token)).rejects.toMatchObject({ status: 401 });
    await expect(session.isLive(token)).resolves.toBe(true);
  });
});
