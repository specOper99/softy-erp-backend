import { Body, Controller, HttpCode, type INestApplication, Post, UseGuards } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { minutes, SkipThrottle, Throttle, ThrottlerModule } from '@nestjs/throttler';
import request from 'supertest';
import { createThrottlers } from '../../config/throttler.config';
import { AuthThrottlerGuard } from './auth-throttler.guard';

@Controller('auth')
@UseGuards(AuthThrottlerGuard)
@SkipThrottle({ short: true, medium: true, long: true })
class LoginController {
  @Post('login')
  @HttpCode(200)
  @Throttle({ default: { limit: 3, ttl: minutes(1) } })
  login(@Body() _body: unknown) {
    return { ok: true };
  }
}

describe('AuthThrottlerGuard', () => {
  let app: INestApplication;
  const originalSwitch = process.env.DISABLE_RATE_LIMITING;

  beforeEach(async () => {
    delete process.env.DISABLE_RATE_LIMITING;
    const configService = { get: (key: string) => (key === 'BFF_SHARED_SECRET' ? 'set' : undefined) };
    const module = await Test.createTestingModule({
      imports: [ThrottlerModule.forRoot({ throttlers: createThrottlers(configService as unknown as ConfigService) })],
      controllers: [LoginController],
    }).compile();
    app = module.createNestApplication();
    // One server for all requests; supertest would otherwise open one for each.
    await app.listen(0);
  });

  afterEach(async () => {
    await app.close();
    if (originalSwitch === undefined) delete process.env.DISABLE_RATE_LIMITING;
    else process.env.DISABLE_RATE_LIMITING = originalSwitch;
  });

  const login = (email: string) => request(app.getHttpServer()).post('/auth/login').send({ email });

  it('enforces the per-route limit and says when to retry', async () => {
    for (let attempt = 0; attempt < 3; attempt++) await login('a@studio.test').expect(200);
    const blocked = await login('A@studio.test ').expect(429);
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
  });

  it('does not let one colleague use up the attempts of another behind the same IP', async () => {
    for (let attempt = 0; attempt < 4; attempt++) await login('a@studio.test');
    await login('b@studio.test').expect(200);
  });

  it('caps attempts across many accounts from one address', async () => {
    for (let attempt = 0; attempt < 100; attempt++) await login(`user${attempt}@studio.test`).expect(200);
    await login('one-more@studio.test').expect(429);
  }, 30_000);
});
