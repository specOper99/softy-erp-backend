import { UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import type { TestingModule } from '@nestjs/testing';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { PasswordHashService } from '../../../common/services/password-hash.service';
import { PlatformRole } from '../domain/enums/platform-role.enum';
import { PlatformUser } from '../domain/entities/platform-user.entity';
import { MFAService } from './mfa.service';
import { PlatformRefreshToken } from '../domain/entities/platform-refresh-token.entity';
import { PlatformAuthService } from './platform-auth.service';

describe('PlatformAuthService', () => {
  let service: PlatformAuthService;
  let platformUserRepository: { findOne: jest.Mock; update: jest.Mock; createQueryBuilder: jest.Mock };
  let recordFailure: jest.Mock;
  let refreshTokenRepository: {
    findOne: jest.Mock;
    save: jest.Mock;
    create: jest.Mock;
    update: jest.Mock;
  };
  let passwordHashService: { verify: jest.Mock };
  let jwtService: { sign: jest.Mock; verify: jest.Mock };
  let mfaService: { verifyToken: jest.Mock; useBackupCode: jest.Mock };

  const activeUser: PlatformUser = {
    id: 'platform-user-1',
    email: 'admin@platform.test',
    fullName: 'Platform Admin',
    passwordHash: 'hash',
    role: PlatformRole.SUPER_ADMIN,
    status: 'active',
    failedLoginAttempts: 0,
    lockedUntil: null,
  } as PlatformUser;

  beforeEach(async () => {
    platformUserRepository = {
      findOne: jest.fn(),
      update: jest.fn().mockResolvedValue({ affected: 1 }),
      createQueryBuilder: jest.fn(),
    };
    recordFailure = jest.fn().mockResolvedValue({ affected: 1 });
    const failureQuery: Record<string, jest.Mock> = { execute: recordFailure };
    for (const step of ['update', 'set', 'where', 'setParameters']) {
      failureQuery[step] = jest.fn().mockReturnValue(failureQuery);
    }
    platformUserRepository.createQueryBuilder.mockReturnValue(failureQuery);
    refreshTokenRepository = {
      findOne: jest.fn(),
      save: jest.fn().mockImplementation((token) => Promise.resolve(token)),
      create: jest.fn().mockImplementation((token) => token),
      update: jest.fn().mockResolvedValue({ affected: 1 }),
    };
    passwordHashService = {
      verify: jest.fn().mockResolvedValue(true),
    };
    jwtService = {
      sign: jest.fn().mockReturnValue('platform-access-token'),
      verify: jest.fn(),
    };
    mfaService = {
      verifyToken: jest.fn(),
      useBackupCode: jest.fn().mockResolvedValue(false),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PlatformAuthService,
        { provide: getRepositoryToken(PlatformUser), useValue: platformUserRepository },
        { provide: getRepositoryToken(PlatformRefreshToken), useValue: refreshTokenRepository },
        { provide: JwtService, useValue: jwtService },
        {
          provide: ConfigService,
          useValue: {
            get: jest.fn((_key: string, defaultValue?: number) => defaultValue),
            getOrThrow: jest.fn().mockReturnValue('platform-jwt-secret-minimum-32-chars'),
          },
        },
        { provide: PasswordHashService, useValue: passwordHashService },
        { provide: MFAService, useValue: mfaService },
      ],
    }).compile();

    service = module.get(PlatformAuthService);
  });

  it('login returns tokens for valid active credentials', async () => {
    platformUserRepository.findOne.mockResolvedValue(activeUser);

    const result = await service.login('admin@platform.test', 'password123');

    expect(result.accessToken).toBe('platform-access-token');
    expect(result.user.email).toBe('admin@platform.test');
    expect(refreshTokenRepository.save).toHaveBeenCalled();
  });

  it('login returns mfaRequired without session tokens when MFA is enabled', async () => {
    platformUserRepository.findOne.mockResolvedValue({ ...activeUser, mfaEnabled: true });
    jwtService.sign.mockReturnValue('mfa-temp-token');

    const result = await service.login('admin@platform.test', 'password123');

    expect(result).toEqual({
      mfaRequired: true,
      tempToken: 'mfa-temp-token',
      accessToken: '',
    });
    expect(refreshTokenRepository.save).not.toHaveBeenCalled();
    expect(jwtService.sign).toHaveBeenCalledWith(
      { sub: activeUser.id, purpose: 'mfa' },
      expect.objectContaining({ expiresIn: 5 * 60, audience: 'platform' }),
    );
  });

  it('login rejects unknown email', async () => {
    platformUserRepository.findOne.mockResolvedValue(null);

    await expect(service.login('missing@platform.test', 'password123')).rejects.toThrow(
      new UnauthorizedException('auth.invalid_credentials'),
    );
  });

  it('login rejects deactivated accounts', async () => {
    platformUserRepository.findOne.mockResolvedValue({ ...activeUser, status: 'suspended' });

    await expect(service.login('admin@platform.test', 'password123')).rejects.toThrow(
      new UnauthorizedException('auth.account_deactivated'),
    );
  });

  it('login rejects invalid password', async () => {
    platformUserRepository.findOne.mockResolvedValue(activeUser);
    passwordHashService.verify.mockResolvedValue(false);

    await expect(service.login('admin@platform.test', 'wrong-password')).rejects.toThrow(
      new UnauthorizedException('auth.invalid_credentials'),
    );
  });

  it('login clears lockout counters on successful authentication', async () => {
    platformUserRepository.findOne.mockResolvedValue({ ...activeUser, failedLoginAttempts: 3 });

    await service.login('admin@platform.test', 'password123');

    expect(platformUserRepository.update).toHaveBeenCalledWith(
      { id: activeUser.id },
      { failedLoginAttempts: 0, lockedUntil: null },
    );
  });

  // Counting and locking are one SQL statement, covered by platform-lockout.integration.spec.ts.
  it('login records a failed attempt on an invalid password', async () => {
    platformUserRepository.findOne.mockResolvedValue(activeUser);
    passwordHashService.verify.mockResolvedValue(false);

    await expect(service.login('admin@platform.test', 'wrong-password')).rejects.toThrow(
      new UnauthorizedException('auth.invalid_credentials'),
    );

    expect(recordFailure).toHaveBeenCalledTimes(1);
  });

  it('login rejects locked-out accounts without checking the password', async () => {
    const lockedUntil = new Date(Date.now() + 60_000);
    platformUserRepository.findOne.mockResolvedValue({ ...activeUser, lockedUntil });

    try {
      await service.login('admin@platform.test', 'password123');
      fail('expected lockout');
    } catch (e) {
      expect(e).toBeInstanceOf(UnauthorizedException);
      expect((e as UnauthorizedException).getResponse()).toMatchObject({
        code: 'auth.account_locked_seconds',
        args: { seconds: 60 },
      });
    }
    expect(passwordHashService.verify).not.toHaveBeenCalled();
  });

  it('login proceeds once a past lockout has expired', async () => {
    const lockedUntil = new Date(Date.now() - 1000);
    platformUserRepository.findOne.mockResolvedValue({ ...activeUser, lockedUntil });

    const result = await service.login('admin@platform.test', 'password123');

    expect(result.accessToken).toBe('platform-access-token');
  });

  it('getSession returns null for inactive users', async () => {
    platformUserRepository.findOne.mockResolvedValue({ ...activeUser, status: 'locked' });

    await expect(service.getSession(activeUser.id)).resolves.toBeNull();
  });

  it('logout revokes refresh token for the current user', async () => {
    await service.logout('refresh-token', activeUser.id);

    expect(refreshTokenRepository.update).toHaveBeenCalledWith(expect.objectContaining({ userId: activeUser.id }), {
      isRevoked: true,
    });
  });

  describe('verifyMfaLogin', () => {
    it('verifies MFA and returns tokens', async () => {
      const mfaEnabledUser = { ...activeUser, mfaEnabled: true, mfaSecret: 'secret' };
      platformUserRepository.findOne.mockResolvedValue(mfaEnabledUser);
      jwtService.verify.mockReturnValue({ sub: mfaEnabledUser.id, purpose: 'mfa' });
      mfaService.verifyToken.mockReturnValue(true);

      const result = await service.verifyMfaLogin('temp-token', '123456');

      expect(result.accessToken).toBe('platform-access-token');
      expect(result.user.id).toBe(mfaEnabledUser.id);
    });

    it('signs in with a backup code', async () => {
      platformUserRepository.findOne.mockResolvedValue({ ...activeUser, mfaEnabled: true, mfaSecret: 'secret' });
      jwtService.verify.mockReturnValue({ sub: activeUser.id, purpose: 'mfa' });
      mfaService.useBackupCode.mockResolvedValue(true);

      const result = await service.verifyMfaLogin('temp-token', 'A1B2C3D4E5');

      expect(result.accessToken).toBe('platform-access-token');
      expect(mfaService.useBackupCode).toHaveBeenCalledWith(activeUser.id, 'A1B2C3D4E5');
      expect(recordFailure).not.toHaveBeenCalled();
    });

    it('counts a wrong backup code as a failed attempt', async () => {
      platformUserRepository.findOne.mockResolvedValue({ ...activeUser, mfaEnabled: true, mfaSecret: 'secret' });
      jwtService.verify.mockReturnValue({ sub: activeUser.id, purpose: 'mfa' });

      await expect(service.verifyMfaLogin('temp-token', 'A1B2C3D4E5')).rejects.toThrow('auth.invalid_recovery_code');
      expect(recordFailure).toHaveBeenCalledTimes(1);
    });

    it('rejects if MFA code is invalid', async () => {
      const mfaEnabledUser = { ...activeUser, mfaEnabled: true, mfaSecret: 'secret' };
      platformUserRepository.findOne.mockResolvedValue(mfaEnabledUser);
      jwtService.verify.mockReturnValue({ sub: mfaEnabledUser.id, purpose: 'mfa' });
      mfaService.verifyToken.mockReturnValue(false);

      await expect(service.verifyMfaLogin('temp-token', 'wrong-code')).rejects.toThrow(UnauthorizedException);
    });

    it('records a failed attempt on an invalid MFA code', async () => {
      const mfaEnabledUser = { ...activeUser, mfaEnabled: true, mfaSecret: 'secret', failedLoginAttempts: 4 };
      platformUserRepository.findOne.mockResolvedValue(mfaEnabledUser);
      jwtService.verify.mockReturnValue({ sub: mfaEnabledUser.id, purpose: 'mfa' });
      mfaService.verifyToken.mockReturnValue(false);

      await expect(service.verifyMfaLogin('temp-token', 'wrong-code')).rejects.toThrow(UnauthorizedException);

      expect(recordFailure).toHaveBeenCalledTimes(1);
    });

    it('clears lockout counters after a successful MFA verification', async () => {
      const mfaEnabledUser = { ...activeUser, mfaEnabled: true, mfaSecret: 'secret', failedLoginAttempts: 3 };
      platformUserRepository.findOne.mockResolvedValue(mfaEnabledUser);
      jwtService.verify.mockReturnValue({ sub: mfaEnabledUser.id, purpose: 'mfa' });
      mfaService.verifyToken.mockReturnValue(true);

      await service.verifyMfaLogin('temp-token', '123456');

      expect(platformUserRepository.update).toHaveBeenCalledWith(
        { id: mfaEnabledUser.id },
        { failedLoginAttempts: 0, lockedUntil: null },
      );
    });

    it('rejects MFA verification while the account is locked out', async () => {
      const lockedUntil = new Date(Date.now() + 60_000);
      const mfaEnabledUser = { ...activeUser, mfaEnabled: true, mfaSecret: 'secret', lockedUntil };
      platformUserRepository.findOne.mockResolvedValue(mfaEnabledUser);
      jwtService.verify.mockReturnValue({ sub: mfaEnabledUser.id, purpose: 'mfa' });

      try {
        await service.verifyMfaLogin('temp-token', '123456');
        fail('expected lockout');
      } catch (e) {
        expect(e).toBeInstanceOf(UnauthorizedException);
        expect((e as UnauthorizedException).getResponse()).toMatchObject({
          code: 'auth.account_locked_seconds',
          args: { seconds: 60 },
        });
      }
      expect(mfaService.verifyToken).not.toHaveBeenCalled();
    });

    it('rejects session access tokens used as MFA temp tokens', async () => {
      jwtService.verify.mockReturnValue({ sub: activeUser.id });

      await expect(service.verifyMfaLogin('session-access-token', '123456')).rejects.toThrow(
        new UnauthorizedException('auth.invalid_mfa_token'),
      );
      expect(mfaService.verifyToken).not.toHaveBeenCalled();
    });
  });
});
