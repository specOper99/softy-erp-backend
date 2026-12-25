import type { NestExpressApplication } from '@nestjs/platform-express';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { createE2eApp } from '../test/utils/create-e2e-app';
import { openLock } from '../test/utils/finance-harness';
import { DistributedLockService } from './common/services/distributed-lock.service';
import { PasswordHashService } from './common/services/password-hash.service';
import { buildTotp, createTotpSecret } from './common/utils/totp.util';
import { Client } from './modules/clients/domain/entities/client.entity';
import { PlatformAuthService } from './modules/platform/application/platform-auth.service';
import { ImpersonationSession } from './modules/platform/domain/entities/impersonation-session.entity';
import { PlatformUser } from './modules/platform/domain/entities/platform-user.entity';
import { PlatformRole } from './modules/platform/domain/enums/platform-role.enum';
import { Tenant } from './modules/tenants/domain/entities/tenant.entity';
import { TenantStatus } from './modules/tenants/domain/enums/tenant-status.enum';
import { User } from './modules/users/domain/entities/user.entity';

const PASSWORD = 'Studio-Pass-123!'.replaceAll('-', '@');
const REASON = 'Requested by the owner in writing';

describe('Accounts and platform administration (whole application, real database)', () => {
  let app: NestExpressApplication;
  let dataSource: DataSource;
  let hasher: PasswordHashService;
  let operator: PlatformUser;
  let platformToken: string;

  const call = (method: 'get' | 'post' | 'delete', path: string, token?: string) => {
    const pending = request(app.getHttpServer())[method](`/api/v1/${path}`);
    return token ? pending.set('Authorization', `Bearer ${token}`) : pending;
  };

  const register = async (extra: Record<string, unknown> = {}) => {
    const email = `${randomUUID()}@studio.test`;
    const response = await call('post', 'auth/register').send({
      email,
      password: PASSWORD,
      companyName: `Studio ${randomUUID()}`,
      ...extra,
    });
    return { email, response, session: response.body.data as { accessToken: string; refreshToken: string } };
  };
  const findUser = (email: string) => dataSource.getRepository(User).findOneByOrFail({ email });
  const createTenant = (values: Partial<Tenant> = {}) =>
    dataSource.getRepository(Tenant).save({ name: 'Studio', slug: `studio-${randomUUID()}`, ...values });

  const createOperator = async (values: Partial<PlatformUser> = {}) =>
    dataSource.getRepository(PlatformUser).save({
      email: `${randomUUID()}@platform.test`,
      fullName: 'Operator',
      passwordHash: await hasher.hash(PASSWORD),
      role: PlatformRole.SUPER_ADMIN,
      status: 'active',
      ...values,
    });

  beforeAll(async () => {
    app = await createE2eApp((builder) => builder.overrideProvider(DistributedLockService).useValue(openLock));
    await app.listen(0, '127.0.0.1');
    dataSource = app.get(DataSource);
    hasher = app.get(PasswordHashService);
    operator = await createOperator();
    platformToken = (await app.get(PlatformAuthService).login(operator.email, PASSWORD)).accessToken!;
  }, 120_000);

  afterAll(async () => app?.close());

  describe('studio registration', () => {
    const timezoneOf = async (email: string) => {
      const { tenantId } = await findUser(email);
      return (await dataSource.getRepository(Tenant).findOneByOrFail({ id: tenantId })).timezone;
    };

    it.each([
      [{ timezone: 'Asia/Baghdad' }, 'Asia/Baghdad'],
      [{ timezone: null }, 'UTC'],
      [{}, 'UTC'],
    ])('with %j starts the studio in %s', async (extra, expected) => {
      const { email, response } = await register(extra);
      expect(response.status).toBe(201);
      expect(await timezoneOf(email)).toBe(expected);
    });

    it.each(['Mars/Base', '+03:00', '', 3])('refuses the timezone %j', async (timezone) => {
      const { response } = await register({ timezone });
      expect(response.status).toBe(400);
    });
  });

  it('marks the session of the request as the current one, also after a refresh', async () => {
    const { email, session } = await register();
    await call('post', 'auth/login').send({ email, password: PASSWORD }).expect(200);
    const list = async (token: string) =>
      (await call('get', 'auth/sessions', token).expect(200)).body.data as Array<{ id: string; isCurrent: boolean }>;

    const before = await list(session.accessToken);
    expect(before).toHaveLength(2);
    expect(before.filter((entry) => entry.isCurrent)).toHaveLength(1);

    const refreshed = await call('post', 'auth/refresh').send({ refreshToken: session.refreshToken }).expect(200);
    const after = await list(refreshed.body.data.accessToken);
    expect(after).toHaveLength(2);
    const current = after.filter((entry) => entry.isCurrent);
    expect(current).toHaveLength(1);
    expect(before.map((entry) => entry.id)).not.toContain(current[0]!.id);
  });

  describe('recovery codes', () => {
    it('of a studio user are only replaced with a proof, and work once', async () => {
      const { email, session } = await register();
      const { secret } = (await call('post', 'auth/mfa/generate', session.accessToken)).body.data as {
        secret: string;
      };
      const code = buildTotp(secret, { issuer: 'x', label: 'x' }).generate();
      await call('post', 'auth/mfa/enable', session.accessToken).send({ code }).expect(200);

      const path = 'auth/mfa/recovery-codes/regenerate';
      const refused = await call('post', path, session.accessToken).expect(400);
      expect(refused.body.code).toBe('auth.mfa_proof_required');
      await call('post', path, session.accessToken).send({ password: 'wrong' }).expect(400);
      const renewed = await call('post', path, session.accessToken).send({ password: PASSWORD });
      expect(renewed.status).toBeLessThan(300);
      const { codes } = renewed.body.data as { codes: string[] };

      const login = await call('post', 'auth/login').send({ email, password: PASSWORD }).expect(200);
      const { tempToken } = login.body.data as { tempToken: string };
      const attempts = await Promise.all(
        Array.from({ length: 4 }, () => call('post', 'auth/mfa/verify-recovery').send({ tempToken, code: codes[0] })),
      );
      expect(attempts.filter((response) => response.status < 300)).toHaveLength(1);
    });

    it('of a platform admin are only replaced with a proof, and sign in once each', async () => {
      const secret = createTotpSecret().base32;
      const admin = await createOperator({ mfaEnabled: true, mfaSecret: secret });
      const signIn = async () =>
        (await call('post', 'platform/auth/login').send({ email: admin.email, password: PASSWORD })).body.data
          .tempToken as string;
      const verify = (tempToken: string, code: string) =>
        call('post', 'platform/mfa/verify-login').send({ tempToken, code });
      const now = () => buildTotp(secret, { issuer: 'x', label: 'x' }).generate();
      const token = (await verify(await signIn(), now())).body.data.accessToken as string;

      const path = 'platform/mfa/regenerate-backup-codes';
      const refused = await call('post', path, token).send({}).expect(400);
      expect(refused.body.code).toBe('auth.mfa_proof_required');
      await call('post', path, token).send({ password: 'wrong' }).expect(400);
      const renewed = await call('post', path, token).send({ code: now() });
      expect(renewed.status).toBeLessThan(300);
      const { backupCodes } = renewed.body.data as { backupCodes: string[] };

      const tempToken = await signIn();
      const attempts = await Promise.all(Array.from({ length: 4 }, () => verify(tempToken, backupCodes[0]!)));
      expect(attempts.filter((response) => response.status < 300)).toHaveLength(1);
      await dataSource.getRepository(PlatformUser).update(admin.id, { failedLoginAttempts: 0, lockedUntil: null });
      const second = await verify(await signIn(), backupCodes[1]!.toLowerCase());
      expect(second.body.data.accessToken).toEqual(expect.any(String));
      const left = await call('get', 'platform/mfa/backup-codes', token).expect(200);
      expect(left.body.data).toMatchObject({ enabled: true, remaining: backupCodes.length - 2 });
    });
  });

  it('records what a platform admin changes while acting as a studio user', async () => {
    const { email } = await register();
    const user = await findUser(email);
    const started = await call('post', `platform/support/tenants/${user.tenantId}/impersonate`, platformToken).send({
      userId: user.id,
      reason: REASON,
    });
    expect(started.status).toBe(201);
    const token = JSON.parse(JSON.stringify(started.body).match(/"token":("[^"]+")/)![1]!) as string;

    await call('get', 'clients?search=secret', token).expect(200);
    await call('post', 'clients?note=secret', token).send({ name: 'Made by support' });
    await call('post', 'clients', token).send({
      name: 'Zain',
      email: `${randomUUID()}@c.test`,
      phone: '+9647701234567',
    });

    const session = await dataSource.getRepository(ImpersonationSession).findOneByOrFail({ targetUserId: user.id });
    expect(session.actionsPerformed).toEqual(
      Array.from({ length: 2 }, () => ({
        action: 'ClientsController.create',
        endpoint: '/api/v1/clients',
        method: 'POST',
        timestamp: expect.any(String),
      })),
    );
    expect(await dataSource.getRepository(Client).countBy({ tenantId: user.tenantId })).toBeGreaterThan(0);

    // The studio's own activity log must not blame its user for it.
    await call('post', 'packages', token).send({ name: 'By support', price: 10 }).expect(201);
    const log = await call('get', 'audit?entityName=ServicePackage', token).expect(200);
    expect(log.body.data.data).toEqual([expect.objectContaining({ userId: user.id, bySupport: true })]);
  });

  it('answers 200, as documented, to changes of a tenant status', async () => {
    const { id } = await createTenant();
    const change = (action: string) =>
      call('post', `platform/tenants/${id}/${action}`, platformToken).send({ reason: REASON });
    await change('suspend').expect(200);
    await change('reactivate').expect(200);
    await call('delete', `platform/tenants/${id}`, platformToken).send({ reason: REASON }).expect(200);

    const log = await call('get', `platform/audit/logs?targetTenantId=${id}`, platformToken).expect(200);
    const entries = JSON.parse(JSON.stringify(log.body)).data.data as Array<Record<string, unknown>>;
    expect(entries.length).toBeGreaterThanOrEqual(3);
    // Who acted, and nothing about how they sign in.
    expect(Object.keys(entries[0]!.platformUser as object).sort()).toEqual(['email', 'fullName', 'id']);
    await call('get', 'platform/audit/logs?targetTenantId=not-an-id', platformToken).expect(400);
    await change('cancel-deletion').expect(200);
    await change('lock').expect(200);
  });

  it('answers 200 to a deletion whose date has passed, with the tenant gone', async () => {
    const { id } = await createTenant();
    const response = await call('delete', `platform/tenants/${id}`, platformToken)
      .send({ reason: REASON, scheduleFor: '2020-01-01T00:00:00.000Z' })
      .expect(200);
    expect(response.body.data).toMatchObject({ id, status: TenantStatus.DELETED });
    await call('get', `platform/tenants/${id}`, platformToken).expect(404);
    await call('delete', `platform/tenants/${id}`, platformToken).send({ reason: REASON }).expect(404);
  });
});
