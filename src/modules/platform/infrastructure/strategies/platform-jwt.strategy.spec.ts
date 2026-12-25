import { UnauthorizedException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { Repository } from 'typeorm';
import type { PlatformUser } from '../../domain/entities/platform-user.entity';
import { PlatformJwtStrategy } from './platform-jwt.strategy';

describe('PlatformJwtStrategy', () => {
  const findOne = jest
    .fn()
    .mockResolvedValue({ id: 'p1', email: 'root@softy.test', role: 'SUPER_ADMIN', status: 'active' });
  const strategy = new PlatformJwtStrategy(
    { getOrThrow: () => 'platform-test-secret' } as unknown as ConfigService,
    { findOne } as unknown as Repository<PlatformUser>,
  );

  it('accepts an access token', async () => {
    await expect(strategy.validate({ sub: 'p1', email: 'root@softy.test', role: 'SUPER_ADMIN' })).resolves.toEqual(
      expect.objectContaining({ id: 'p1', aud: 'platform' }),
    );
  });

  it('rejects the MFA temp token, which only proves the password', async () => {
    const mfaToken = { sub: 'p1', purpose: 'mfa' } as unknown as Parameters<typeof strategy.validate>[0];
    await expect(strategy.validate(mfaToken)).rejects.toBeInstanceOf(UnauthorizedException);
  });
});
