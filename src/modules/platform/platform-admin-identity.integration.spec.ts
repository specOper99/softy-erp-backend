import { ValidationPipe } from '@nestjs/common';
import type { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import { join } from 'node:path';
import { AcceptLanguageResolver, I18nModule } from 'nestjs-i18n';
import { TOTP } from 'otpauth';
import request from 'supertest';
import type { DataSource } from 'typeorm';
import { PasswordHashService } from '../../common/services/password-hash.service';
import { AuthService } from '../auth/application/auth.service';
import type { TokenPayload } from '../auth/application/token.service';
import { Tenant } from '../tenants/domain/entities/tenant.entity';
import { User } from '../users/domain/entities/user.entity';
import { Role } from '../users/domain/enums/role.enum';
import { MFAController } from './api/controllers/mfa.controller';
import { PlatformSecurityController } from './api/controllers/platform-security.controller';
import { PlatformSupportController } from './api/controllers/platform-support.controller';
import { ImpersonationService } from './application/impersonation.service';
import { MFAService } from './application/mfa.service';
import { PlatformAuditService } from './application/platform-audit.service';
import { PlatformSecurityService } from './application/platform-security.service';
import { ImpersonationSession } from './domain/entities/impersonation-session.entity';
import { PlatformAuditLog } from './domain/entities/platform-audit-log.entity';
import { PlatformUser } from './domain/entities/platform-user.entity';
import { PlatformRole } from './domain/enums/platform-role.enum';
import { PlatformJwtStrategy } from './infrastructure/strategies/platform-jwt.strategy';
import { AuthThrottlerGuard } from '../../common/guards/auth-throttler.guard';
import { createTestDataSource } from '../../../test/utils/create-test-datasource';

const PLATFORM_SECRET = 'platform-integration-secret-0123456789abc';
const TENANT_SECRET = 'tenant-integration-secret-0123456789abcde';

/** Real controllers, guards, strategy and validation: the bugs here were all in how those fit together. */
describe('Platform admin identity in support, security and MFA routes (real database)', () => {
  let app: INestApplication<Server>;
  let dataSource: DataSource;
  const jwt = new JwtService({});
  const hasher = new PasswordHashService();
  const config: Record<string, string> = {
    PLATFORM_JWT_SECRET: PLATFORM_SECRET,
    'auth.jwtSecret': TENANT_SECRET,
    JWT_ALLOWED_ALGORITHMS: 'HS256',
  };

  beforeAll(async () => {
    dataSource = await createTestDataSource().initialize();

    const audit = new PlatformAuditService(dataSource.getRepository(PlatformAuditLog));
    const configService = {
      get: (key: string, fallback?: unknown) => config[key] ?? fallback,
      getOrThrow: (key: string) => config[key],
    } as unknown as ConfigService;
    const unused = {} as never;

    const module = await Test.createTestingModule({
      imports: [
        PassportModule.register({ defaultStrategy: 'platform-jwt' }),
        I18nModule.forRoot({
          fallbackLanguage: 'en',
          loaderOptions: { path: join(__dirname, '../../common/i18n/translations/') },
          resolvers: [AcceptLanguageResolver],
        }),
      ],
      controllers: [MFAController, PlatformSupportController, PlatformSecurityController],
      providers: [
        PlatformJwtStrategy,
        { provide: ConfigService, useValue: configService },
        { provide: getRepositoryToken(PlatformUser), useValue: dataSource.getRepository(PlatformUser) },
        { provide: MFAService, useValue: new MFAService(dataSource.getRepository(PlatformUser), hasher) },
        {
          provide: ImpersonationService,
          useValue: new ImpersonationService(
            dataSource.getRepository(ImpersonationSession),
            audit,
            jwt,
            configService,
            dataSource,
          ),
        },
        {
          provide: PlatformSecurityService,
          useValue: new PlatformSecurityService(
            dataSource.getRepository(Tenant),
            dataSource.getRepository(User),
            unused,
            audit,
            hasher,
            unused,
            unused,
          ),
        },
      ],
    })
      .overrideGuard(AuthThrottlerGuard)
      .useValue({ canActivate: () => true })
      .compile();

    app = module.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();
  });

  afterAll(async () => {
    await app?.close();
    await dataSource?.destroy();
  });

  const createAdmin = async () => {
    const admin = await dataSource.getRepository(PlatformUser).save({
      email: `${randomUUID()}@platform.test`,
      fullName: 'Admin',
      passwordHash: await hasher.hash('Password123!'),
      role: PlatformRole.SUPER_ADMIN,
      status: 'active',
    });
    const token = jwt.sign(
      { sub: admin.id, email: admin.email, role: admin.role },
      { secret: PLATFORM_SECRET, audience: 'platform', expiresIn: '5m' },
    );
    const call = (method: 'get' | 'post' | 'delete', path: string) =>
      request(app.getHttpServer())[method](path).set('Authorization', `Bearer ${token}`);
    return { admin, call };
  };

  const createStudioUser = async () => {
    const id = randomUUID();
    const tenant = await dataSource.getRepository(Tenant).save({ name: `Studio ${id}`, slug: `studio-${id}` });
    const user = await dataSource.getRepository(User).save({
      email: `${id}@studio.test`,
      passwordHash: 'x',
      role: Role.ADMIN,
      tenantId: tenant.id,
    });
    return { tenant, user };
  };

  const codeFor = (secret: string) => new TOTP({ secret }).generate();

  it('enrols, protects and removes MFA for the signed-in admin only', async () => {
    const other = await createAdmin();
    const { admin, call } = await createAdmin();
    const load = async (id: string) =>
      dataSource
        .getRepository(PlatformUser)
        .findOneOrFail({ where: { id }, select: ['id', 'mfaEnabled', 'mfaSecret'] });

    const setup = await call('post', '/platform/mfa/setup').expect(200);
    const secret = (setup.body as { secret: string }).secret;
    expect(await load(admin.id)).toMatchObject({ mfaEnabled: false, mfaSecret: secret });

    await call('post', '/platform/mfa/verify').send({ code: '12' }).expect(400);
    await call('post', '/platform/mfa/verify')
      .send({ code: codeFor(secret) })
      .expect(200);
    expect(await load(admin.id)).toMatchObject({ mfaEnabled: true, mfaSecret: secret });

    // Starting over must not replace the secret that is in use.
    await call('post', '/platform/mfa/setup').expect(400);
    expect(await load(admin.id)).toMatchObject({ mfaEnabled: true, mfaSecret: secret });

    await call('post', '/platform/mfa/disable').send({ password: 'wrong' }).expect(400);
    await call('post', '/platform/mfa/disable').send({ password: 'Password123!' }).expect(200);
    expect(await load(admin.id)).toMatchObject({ mfaEnabled: false, mfaSecret: null });
    expect(await load(other.admin.id)).toMatchObject({ mfaEnabled: false, mfaSecret: null });
  });

  it('ending an impersonation ends its access at once', async () => {
    const { admin, call } = await createAdmin();
    const { tenant, user } = await createStudioUser();

    const started = await call('post', `/platform/support/tenants/${tenant.id}/impersonate`)
      .send({ userId: user.id, reason: 'Ticket 42' })
      .expect(201);
    const { sessionId, token } = started.body as { sessionId: string; token: string };

    const unused = {} as never;
    const auth = new AuthService(
      { findOne: async () => user } as never, unused, unused, unused, unused, unused, unused, unused,
      dataSource, unused, unused, unused, unused,
    ); // prettier-ignore
    const payload = jwt.verify<TokenPayload>(token, { secret: TENANT_SECRET });
    expect(payload.impersonatedBy).toBe(admin.id);
    await expect(auth.validateUser(payload)).resolves.toBe(user);

    await call('delete', `/platform/support/impersonate/${sessionId}`).send({}).expect(200);
    await expect(auth.validateUser(payload)).rejects.toThrow('platform.impersonation_session_ended');

    const actions = await dataSource.getRepository(PlatformAuditLog).findBy({ platformUserId: admin.id });
    expect(actions.map((entry) => entry.action)).toEqual(
      expect.arrayContaining(['IMPERSONATION_STARTED', 'IMPERSONATION_ENDED']),
    );
  });

  it('shows an admin only their own impersonation sessions', async () => {
    const first = await createAdmin();
    const second = await createAdmin();
    const { tenant, user } = await createStudioUser();
    await first
      .call('post', `/platform/support/tenants/${tenant.id}/impersonate`)
      .send({ userId: user.id, reason: 'Ticket 43' })
      .expect(201);

    const own = await first.call('get', '/platform/support/impersonate/active').expect(200);
    const foreign = await second.call('get', '/platform/support/impersonate/active').expect(200);
    const history = await second.call('get', '/platform/support/impersonate/history').expect(200);
    expect(own.body).toHaveLength(1);
    expect(foreign.body).toEqual([]);
    expect(history.body).toEqual([]);
  });

  it('writes an audit record for security operations', async () => {
    const { admin, call } = await createAdmin();
    const { tenant } = await createStudioUser();

    await call('post', `/platform/security/tenants/${tenant.id}/ip-allowlist`)
      .send({ ipAddresses: ['203.0.113.7'], reason: 'Customer request, ticket 44' })
      .expect(204);

    const entries = await dataSource.getRepository(PlatformAuditLog).findBy({ platformUserId: admin.id });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ targetTenantId: tenant.id, reason: 'Customer request, ticket 44' });
  });
});
