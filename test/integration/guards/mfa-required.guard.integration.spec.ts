import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { Role } from '../../../src/modules/users/domain/enums/role.enum';
import type * as E2eApp from '../../utils/create-e2e-app';

describe('MfaRequiredGuard integration', () => {
  let app: INestApplication;
  let accessToken: string;
  let userTenantId: string;
  const testPassword = 'ComplexPass123!';

  beforeAll(async () => {
    // The test environment switches the requirement off, and AppModule reads it as soon as it is loaded.
    process.env.MFA_REQUIRED_ROLES = Role.ADMIN;
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { createE2eApp } = require('../../utils/create-e2e-app') as typeof E2eApp;
    app = await createE2eApp();

    const registerRes = await request(app.getHttpServer())
      .post('/api/v1/auth/register')
      .send({
        email: `mfa-guard-${Date.now()}@example.com`,
        password: testPassword,
        companyName: `MFA Guard Corp ${Date.now()}`,
      })
      .expect(201);

    accessToken = registerRes.body.data.accessToken;
    userTenantId = registerRes.body.data.user.tenantId;
  });

  afterAll(async () => {
    process.env.MFA_REQUIRED_ROLES = '';
    await app?.close();
  });

  it('returns 403 auth.mfa_required_enable on @MfaRequired route when ADMIN has isMfaEnabled=false', async () => {
    const response = await request(app.getHttpServer())
      .post('/api/v1/users')
      .set('Authorization', `Bearer ${accessToken}`)
      .set('Host', `${userTenantId}.example.com`)
      .send({
        email: `new-user-${Date.now()}@example.com`,
        password: testPassword,
        role: Role.FIELD_STAFF,
      })
      .expect(403);

    expect(response.body.code).toBe('auth.mfa_required_enable');
  });
});
