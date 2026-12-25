import type { INestApplication } from '@nestjs/common';
import { createHmac } from 'node:crypto';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { createE2eApp } from './utils/create-e2e-app';
import { seedTestDatabase } from './utils/seed-data';

function decodeBase32(secret: string): Buffer {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const normalized = secret.toUpperCase().replace(/=+$/g, '').replace(/\s+/g, '');
  let bits = '';

  for (const char of normalized) {
    const value = alphabet.indexOf(char);
    if (value === -1) {
      throw new Error(`Invalid base32 character: ${char}`);
    }
    bits += value.toString(2).padStart(5, '0');
  }

  const bytes: number[] = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) {
    bytes.push(Number.parseInt(bits.slice(i, i + 8), 2));
  }

  return Buffer.from(bytes);
}

function generateTotp(secret: string, timestamp = Date.now()): string {
  const timeStep = 30;
  const digits = 6;
  const counter = Math.floor(timestamp / 1000 / timeStep);
  const counterBuffer = Buffer.alloc(8);
  counterBuffer.writeBigUInt64BE(BigInt(counter));

  const hmac = createHmac('sha1', decodeBase32(secret)).update(counterBuffer).digest();
  const offset = hmac[hmac.length - 1]! & 0x0f;
  const binary =
    ((hmac[offset]! & 0x7f) << 24) |
    ((hmac[offset + 1]! & 0xff) << 16) |
    ((hmac[offset + 2]! & 0xff) << 8) |
    (hmac[offset + 3]! & 0xff);

  return (binary % 10 ** digits).toString().padStart(digits, '0');
}

describe('MFA E2E Tests', () => {
  let app: INestApplication;
  let accessToken: string;
  let testEmail: string;
  const testPassword = 'ComplexPass123!';
  let mfaSecret: string;
  let userTenantId: string;

  beforeAll(async () => {
    app = await createE2eApp();

    // Seed database (not needed for MFA test, but kept for future use)
    const dataSource = app.get(DataSource);
    await seedTestDatabase(dataSource);

    testEmail = `mfa-test-${Date.now()}@example.com`;
  });

  afterAll(async () => {
    await app.close();
  });

  it('1. Register User', async () => {
    const response = await request(app.getHttpServer())
      .post('/api/v1/auth/register')
      .send({
        email: testEmail,
        password: testPassword,
        companyName: `MFA Corp ${Date.now()}`,
      })
      .expect(201);

    accessToken = response.body.data.accessToken;
    userTenantId = response.body.data.user?.tenantId;
    expect(accessToken).toBeDefined();
    expect(userTenantId).toBeDefined();
  });

  it('1b. FREE-plan tenant can access MFA enrollment (no subscription gate)', async () => {
    const tenantResponse = await request(app.getHttpServer())
      .get('/api/v1/tenants')
      .set('Authorization', `Bearer ${accessToken}`)
      .set('Host', `${userTenantId}.example.com`)
      .expect(200);

    expect(tenantResponse.body.data[0]?.subscriptionPlan).toBe('FREE');

    await request(app.getHttpServer())
      .post('/api/v1/auth/mfa/generate')
      .set('Authorization', `Bearer ${accessToken}`)
      .set('Host', `${userTenantId}.example.com`)
      .expect(201);
  });

  it('2. Generate MFA Secret', async () => {
    const response = await request(app.getHttpServer())
      .post('/api/v1/auth/mfa/generate')
      .set('Authorization', `Bearer ${accessToken}`)
      .expect(201);

    expect(response.body.data).toHaveProperty('secret');
    expect(response.body.data).toHaveProperty('qrCodeUrl');
    mfaSecret = response.body.data.secret;
  });

  it('3. Enable MFA', async () => {
    const code = generateTotp(mfaSecret);
    await request(app.getHttpServer())
      .post('/api/v1/auth/mfa/enable')
      .set('Authorization', `Bearer ${accessToken}`)
      .send({ code })
      .expect(200);
  });

  it('4. Login without MFA code (should return requiresMfa)', async () => {
    const response = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .set('Host', `${userTenantId}.example.com`)
      .send({
        email: testEmail,
        password: testPassword,
      })
      .expect(200);

    expect(response.body.data.requiresMfa).toBe(true);
    expect(response.body.data.tempToken).toBeDefined();
  });

  it('5. Verify MFA with TOTP code (should succeed)', async () => {
    const loginRes = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .set('Host', `${userTenantId}.example.com`)
      .send({
        email: testEmail,
        password: testPassword,
      })
      .expect(200);

    const code = generateTotp(mfaSecret);
    const response = await request(app.getHttpServer())
      .post('/api/v1/auth/mfa/verify-totp')
      .set('Host', `${userTenantId}.example.com`)
      .send({
        tempToken: loginRes.body.data.tempToken,
        code,
      })
      .expect(200);

    expect(response.body.data).toHaveProperty('accessToken');
  });

  it('6. Disable MFA', async () => {
    const loginRes = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .set('Host', `${userTenantId}.example.com`)
      .send({
        email: testEmail,
        password: testPassword,
      })
      .expect(200);

    const code = generateTotp(mfaSecret);
    const response = await request(app.getHttpServer())
      .post('/api/v1/auth/mfa/verify-totp')
      .set('Host', `${userTenantId}.example.com`)
      .send({
        tempToken: loginRes.body.data.tempToken,
        code,
      })
      .expect(200);

    const newToken = response.body.data.accessToken;

    // A stolen session alone must not be able to switch MFA off or replace the authenticator.
    for (const path of ['disable', 'generate', 'recovery-codes/regenerate']) {
      for (const proof of [{}, { password: 'NotThePassword1!' }]) {
        const refused = await request(app.getHttpServer())
          .post(`/api/v1/auth/mfa/${path}`)
          .set('Authorization', `Bearer ${newToken}`)
          .set('Host', `${userTenantId}.example.com`)
          .send(proof);
        expect({ path, proof, status: refused.status }).toEqual({ path, proof, status: 400 });
      }
    }

    await request(app.getHttpServer())
      .post('/api/v1/auth/mfa/disable')
      .set('Authorization', `Bearer ${newToken}`)
      .set('Host', `${userTenantId}.example.com`)
      .send({ password: testPassword })
      .expect(200);
  });

  it('7. Login without MFA code (should succeed after disable)', async () => {
    const response = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .set('Host', `${userTenantId}.example.com`)
      .send({
        email: testEmail,
        password: testPassword,
      })
      .expect(200);

    accessToken = response.body.data.accessToken;
    expect(accessToken).toBeTruthy();
  });

  // Recovery Codes tests
  let recoveryCodes: string[];

  it('8. Re-enable MFA and receive recovery codes', async () => {
    const generateRes = await request(app.getHttpServer())
      .post('/api/v1/auth/mfa/generate')
      .set('Authorization', `Bearer ${accessToken}`)
      .set('Host', `${userTenantId}.example.com`)
      .expect(201);

    mfaSecret = generateRes.body.data.secret;

    const code = generateTotp(mfaSecret);
    const response = await request(app.getHttpServer())
      .post('/api/v1/auth/mfa/enable')
      .set('Authorization', `Bearer ${accessToken}`)
      .set('Host', `${userTenantId}.example.com`)
      .send({ code })
      .expect(200);

    expect(response.body.data).toHaveProperty('codes');
    expect(response.body.data).toHaveProperty('remaining');
    expect(response.body.data.codes).toHaveLength(10);
    expect(response.body.data.remaining).toBe(10);

    recoveryCodes = response.body.data.codes;

    recoveryCodes.forEach((code) => {
      expect(code).toMatch(/^[0-9A-F]{8}$/);
    });
  });

  it('9. Login with recovery code (should succeed)', async () => {
    const loginRes = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .set('Host', `${userTenantId}.example.com`)
      .send({
        email: testEmail,
        password: testPassword,
      })
      .expect(200);

    const recoveryCode = recoveryCodes[0];
    const response = await request(app.getHttpServer())
      .post('/api/v1/auth/mfa/verify-recovery')
      .set('Host', `${userTenantId}.example.com`)
      .send({
        tempToken: loginRes.body.data.tempToken,
        code: recoveryCode,
      })
      .expect(200);

    expect(response.body.data).toHaveProperty('accessToken');
    accessToken = response.body.data.accessToken;
  });

  it('10. Reused recovery code should fail', async () => {
    const loginRes = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .set('Host', `${userTenantId}.example.com`)
      .send({
        email: testEmail,
        password: testPassword,
      })
      .expect(200);

    const recoveryCode = recoveryCodes[0];
    await request(app.getHttpServer())
      .post('/api/v1/auth/mfa/verify-recovery')
      .set('Host', `${userTenantId}.example.com`)
      .send({
        tempToken: loginRes.body.data.tempToken,
        code: recoveryCode,
      })
      .expect(401);
  });

  it('11. Check remaining recovery codes (should be 9)', async () => {
    const response = await request(app.getHttpServer())
      .get('/api/v1/auth/mfa/recovery-codes')
      .set('Authorization', `Bearer ${accessToken}`)
      .set('Host', `${userTenantId}.example.com`)
      .expect(200);

    expect(response.body.data.remaining).toBe(9);
    expect(response.body.data.codes).toEqual([]);
  });

  it('12. Use additional recovery codes to trigger low warning', async () => {
    for (let i = 1; i <= 7; i++) {
      const code = recoveryCodes[i];
      const loginRes = await request(app.getHttpServer())
        .post('/api/v1/auth/login')
        .set('Host', `${userTenantId}.example.com`)
        .send({
          email: testEmail,
          password: testPassword,
        })
        .expect(200);

      const response = await request(app.getHttpServer())
        .post('/api/v1/auth/mfa/verify-recovery')
        .set('Host', `${userTenantId}.example.com`)
        .send({
          tempToken: loginRes.body.data.tempToken,
          code,
        })
        .expect(200);
      accessToken = response.body.data.accessToken;

      await new Promise((resolve) => setTimeout(resolve, 100));
    }

    const response = await request(app.getHttpServer())
      .get('/api/v1/auth/mfa/recovery-codes')
      .set('Authorization', `Bearer ${accessToken}`)
      .set('Host', `${userTenantId}.example.com`)
      .expect(200);

    expect(response.body.data.remaining).toBe(2);
    expect(response.body.data.warning).toContain('Only 2 recovery codes remaining');
  });

  it('13. Regenerate recovery codes should work', async () => {
    const response = await request(app.getHttpServer())
      .post('/api/v1/auth/mfa/recovery-codes/regenerate')
      .set('Authorization', `Bearer ${accessToken}`)
      .set('Host', `${userTenantId}.example.com`)
      .send({ password: testPassword })
      .expect(200);

    expect(response.body.data.codes).toHaveLength(10);
    expect(response.body.data.remaining).toBe(10);

    const newCodes = response.body.data.codes;
    expect(newCodes.filter((newCode: string) => recoveryCodes.includes(newCode))).toEqual([]);
  });

  it('14. Old recovery codes should not work after regeneration', async () => {
    const oldCode = recoveryCodes[8];

    const loginRes = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .set('Host', `${userTenantId}.example.com`)
      .send({
        email: testEmail,
        password: testPassword,
      })
      .expect(200);

    const response = await request(app.getHttpServer())
      .post('/api/v1/auth/mfa/verify-recovery')
      .set('Host', `${userTenantId}.example.com`)
      .send({
        tempToken: loginRes.body.data.tempToken,
        code: oldCode,
      });

    expect(response.status).toBe(401);
  });

  it('14. Invalid recovery code should fail', async () => {
    const loginRes = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .set('Host', `${userTenantId}.example.com`)
      .send({
        email: testEmail,
        password: testPassword,
      })
      .expect(200);

    const response = await request(app.getHttpServer())
      .post('/api/v1/auth/mfa/verify-recovery')
      .set('Host', `${userTenantId}.example.com`)
      .send({
        tempToken: loginRes.body.data.tempToken,
        code: 'INVALID1',
      });

    expect(response.status).toBe(401);
  });

  it('15. Final login without MFA code (cleanup check)', async () => {
    const loginRes = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .set('Host', `${userTenantId}.example.com`)
      .send({
        email: testEmail,
        password: testPassword,
      })
      .expect(200);

    const code = generateTotp(mfaSecret);
    const response = await request(app.getHttpServer())
      .post('/api/v1/auth/mfa/verify-totp')
      .set('Host', `${userTenantId}.example.com`)
      .send({
        tempToken: loginRes.body.data.tempToken,
        code,
      })
      .expect(200);

    const newToken = response.body.data.accessToken;

    await request(app.getHttpServer())
      .post('/api/v1/auth/mfa/disable')
      .set('Authorization', `Bearer ${newToken}`)
      .set('Host', `${userTenantId}.example.com`)
      .send({ code: generateTotp(mfaSecret) })
      .expect(200);

    const finalLogin = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .set('Host', `${userTenantId}.example.com`)
      .send({
        email: testEmail,
        password: testPassword,
      })
      .expect(200);
    expect(finalLogin.body.data.accessToken).toBeTruthy();
  });
});
