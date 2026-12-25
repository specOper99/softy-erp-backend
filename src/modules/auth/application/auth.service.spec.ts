import type { Logger } from '@nestjs/common';
import { NotFoundException, UnauthorizedException } from '@nestjs/common';
import type { TestingModule } from '@nestjs/testing';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { createMockUser } from '../../../../test/helpers/mock-factories';
import { CacheUtilsService } from '../../../common/cache/cache-utils.service';
import { EncryptionService } from '../../../common/services/encryption.service';
import { GeoIpService } from '../../../common/services/geoip.service';
import { TenantContextService } from '../../../common/services/tenant-context.service';
import { MailService } from '../../mail/application/mail.service';
import { TenantsService } from '../../tenants/application/tenants.service';
import type { User } from '../../users/domain/entities/user.entity';
import { Role } from '../../users/domain/enums/role.enum';
import { UsersService } from '../../users/application/users.service';
import { AuthService } from './auth.service';
import { EmailVerificationToken } from '../domain/entities/email-verification-token.entity';
import { PasswordResetToken } from '../domain/entities/password-reset-token.entity';
import { RefreshToken } from '../domain/entities/refresh-token.entity';
import { AccountLockoutService } from './account-lockout.service';
import { MfaTokenService } from './mfa-token.service';
import { MfaService } from './mfa.service';
import { PasswordService } from './password.service';
import { SessionService } from './session.service';
import { TokenBlacklistService } from './token-blacklist.service';
import type { TokenPayload } from './token.service';
import { TokenService } from './token.service';

import { TEST_SECRETS } from '../../../../test/secrets';

// Test password constants
const TEST_PASSWORD = TEST_SECRETS.PASSWORD;
const TEST_WRONG_PASSWORD = TEST_SECRETS.WRONG_PASSWORD;

describe('AuthService - Comprehensive Tests', () => {
  let service: AuthService;
  let _usersService: UsersService;
  let _tenantsService: TenantsService;
  let passwordService: PasswordService;
  let lockoutService: AccountLockoutService;

  const mockUser = createMockUser({
    id: 'test-uuid-123',
    tenantId: 'tenant-123',
    role: Role.FIELD_STAFF, // Override specifically
    emailVerified: true,
  });

  const mockTenant = {
    id: 'tenant-123',
    name: 'Test Tenant',
    slug: 'test-tenant',
    subscriptionPlan: 'FREE',
    status: 'ACTIVE',
  };

  const mockUsersService = {
    create: jest.fn(),
    createWithManager: jest.fn(),
    findByEmail: jest.fn(),
    findByEmailGlobal: jest.fn(),
    findByEmailWithMfaSecret: jest.fn(),
    findByEmailWithMfaSecretGlobal: jest.fn(),
    findByIdWithMfaSecret: jest.fn(),
    findByIdWithRecoveryCodes: jest.fn(),
    findByIdWithRecoveryCodesGlobal: jest.fn(),
    findOne: jest.fn(),
    validatePassword: jest.fn(),
    updateMfaSecret: jest.fn(),
    update: jest.fn(),
    updateMfaRecoveryCodes: jest.fn(),
  };

  const mockTenantsService = {
    create: jest.fn(),
    createWithManager: jest.fn(),
    findBySlug: jest.fn(),
    findOne: jest.fn(),
  };

  const mockTokenService = {
    generateTokens: jest.fn().mockResolvedValue({
      accessToken: 'mock-jwt-token',
      refreshToken: 'mock-refresh-token',
      expiresIn: 900,
    }),
    signAccessToken: jest.fn().mockReturnValue('signed-access-token'),
    rotateRefreshToken: jest.fn(),
    revokeTokenFamily: jest.fn().mockResolvedValue(1),
    accessTokenExpiresIn: 900,
    refreshTokenExpiresIn: 7,
    hashToken: jest.fn().mockReturnValue('mock-token-hash'),
    revokeToken: jest.fn().mockResolvedValue(undefined),
    revokeAllUserTokens: jest.fn().mockResolvedValue(3),
    revokeOtherSessions: jest.fn().mockResolvedValue(4),
    getActiveSessions: jest.fn().mockResolvedValue([]),
    cleanupExpiredTokens: jest.fn().mockResolvedValue(10),
  };

  const mockMfaService = {
    generateMfaSecret: jest.fn().mockResolvedValue({
      secret: 'SECRET',
      qrCodeUrl: 'data:image/png;base64,...',
    }),
    enableMfa: jest
      .fn()
      .mockResolvedValue(['code1', 'code2', 'code3', 'code4', 'code5', 'code6', 'code7', 'code8', 'code9', 'code10']),
    disableMfa: jest.fn().mockResolvedValue(undefined),
    verifyRecoveryCode: jest.fn().mockResolvedValue(false),
    getRemainingRecoveryCodes: jest.fn().mockResolvedValue(10),
  };

  const mockMfaTokenService = {
    createTempToken: jest.fn().mockResolvedValue('test-mfa-temp-token'),
    getTempToken: jest.fn().mockResolvedValue(undefined),
    consumeTempToken: jest.fn().mockResolvedValue(undefined),
  };

  const mockSessionService = {
    getActiveSessions: jest.fn().mockResolvedValue([]),
    revokeSession: jest.fn().mockResolvedValue(undefined),
    revokeOtherSessions: jest.fn().mockResolvedValue(4),
    logoutAllSessions: jest.fn().mockResolvedValue(5),
    checkNewDevice: jest.fn().mockResolvedValue(undefined),
    checkSuspiciousActivity: jest.fn().mockResolvedValue(undefined),
  };

  const mockRefreshTokenRepository = {
    create: jest.fn().mockImplementation((data) => ({ id: 'token-id', ...data })),
    save: jest.fn().mockImplementation((token) => Promise.resolve(token)),
    findOne: jest.fn(),
    update: jest.fn().mockResolvedValue({ affected: 1 }),
    delete: jest.fn().mockResolvedValue({ affected: 0 }),
    find: jest.fn().mockResolvedValue([]),
  };

  const mockPasswordResetRepository = {
    create: jest.fn().mockReturnValue({}),
    save: jest.fn(),
    findOne: jest.fn(),
    update: jest.fn(),
  };

  const mockEmailVerificationRepository = {
    create: jest.fn().mockReturnValue({}),
    save: jest.fn(),
    findOne: jest.fn(),
    update: jest.fn(),
  };

  const mockTransactionManager = {
    findOne: jest.fn(),
    save: jest.fn().mockImplementation((token) => Promise.resolve(token)),
    update: jest.fn().mockResolvedValue({ affected: 1 }),
  };

  const mockQueryRunner = {
    connect: jest.fn(),
    startTransaction: jest.fn(),
    commitTransaction: jest.fn(),
    rollbackTransaction: jest.fn(),
    release: jest.fn(),
    manager: mockTransactionManager,
    isTransactionActive: true,
  };

  const mockDataSource = {
    createQueryRunner: jest.fn().mockReturnValue(mockQueryRunner),
    manager: {
      update: jest.fn().mockResolvedValue({ affected: 1 }),
    },
    transaction: jest.fn().mockImplementation((callback) => {
      return callback(mockTransactionManager);
    }),
  };

  const mockMailService = {
    queuePasswordReset: jest.fn().mockResolvedValue(undefined),
    queueEmailVerification: jest.fn().mockResolvedValue(undefined),
  };

  const mockEncryptionService = {
    encrypt: jest.fn().mockImplementation((s: string) => `encrypted-${s}`),
    decrypt: jest.fn().mockImplementation((s: string) => s.replace(/^encrypted-/, '')),
  };

  const mockGeoIpService = {
    lookup: jest.fn().mockResolvedValue({
      country: 'US',
      city: 'New York',
      ll: [40.7128, -74.006],
    }),
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AuthService,
        { provide: UsersService, useValue: mockUsersService },
        { provide: TenantsService, useValue: mockTenantsService },
        { provide: TokenService, useValue: mockTokenService },
        { provide: MfaService, useValue: mockMfaService },
        { provide: MfaTokenService, useValue: mockMfaTokenService },
        { provide: SessionService, useValue: mockSessionService },
        { provide: GeoIpService, useValue: mockGeoIpService },
        {
          provide: getRepositoryToken(RefreshToken),
          useValue: mockRefreshTokenRepository,
        },
        {
          provide: getRepositoryToken(PasswordResetToken),
          useValue: mockPasswordResetRepository,
        },
        {
          provide: getRepositoryToken(EmailVerificationToken),
          useValue: mockEmailVerificationRepository,
        },
        { provide: DataSource, useValue: mockDataSource },
        {
          provide: AccountLockoutService,
          useValue: {
            isLockedOut: jest.fn().mockResolvedValue({ locked: false }),
            recordFailedAttempt: jest.fn().mockResolvedValue(false),
            clearAttempts: jest.fn().mockResolvedValue(undefined),
          },
        },
        { provide: MailService, useValue: mockMailService },
        { provide: EncryptionService, useValue: mockEncryptionService },
        {
          provide: PasswordService,
          useValue: {
            forgotPassword: jest.fn().mockResolvedValue(undefined),
            resetPassword: jest.fn().mockResolvedValue(undefined),
          },
        },
        {
          provide: TokenBlacklistService,
          useValue: {
            blacklistToken: jest.fn().mockResolvedValue(undefined),
            isBlacklisted: jest.fn().mockResolvedValue(false),
          },
        },
        {
          provide: CacheUtilsService,
          useValue: {
            get: jest.fn().mockResolvedValue(null),
            set: jest.fn().mockResolvedValue(undefined),
          },
        },
      ],
    }).compile();

    service = module.get<AuthService>(AuthService);
    _usersService = module.get<UsersService>(UsersService);
    _tenantsService = module.get<TenantsService>(TenantsService);
    passwordService = module.get<PasswordService>(PasswordService);
    lockoutService = module.get<AccountLockoutService>(AccountLockoutService);

    jest.clearAllMocks();

    mockTenantsService.findOne.mockResolvedValue(mockTenant);

    jest.spyOn(TenantContextService, 'getTenantId').mockReturnValue(undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('register', () => {
    it('should register new user and return auth response', async () => {
      mockTenantsService.findBySlug.mockRejectedValue(new NotFoundException('Not Found'));
      mockTenantsService.createWithManager.mockResolvedValue(mockTenant);
      mockUsersService.findByEmailGlobal.mockResolvedValue(null);
      mockUsersService.createWithManager.mockResolvedValue(mockUser);

      const dto = {
        email: 'new@example.com',
        password: TEST_PASSWORD,
        companyName: 'Test Tenant',
      };
      const result = await service.register(dto);

      expect(result).toHaveProperty('accessToken', 'mock-jwt-token');
      expect(result).toHaveProperty('refreshToken');
      expect(result.user).toHaveProperty('email', mockUser.email);
      expect(mockTenantsService.createWithManager).toHaveBeenCalled();
    });

    it('should create user with ADMIN role when specified', async () => {
      mockTenantsService.findBySlug.mockRejectedValue(new NotFoundException('Not Found'));
      mockTenantsService.createWithManager.mockResolvedValue(mockTenant);
      mockUsersService.findByEmailGlobal.mockResolvedValue(null);
      mockUsersService.createWithManager.mockResolvedValue({
        ...mockUser,
        role: Role.ADMIN,
      });

      const dto = {
        email: 'admin@example.com',
        password: TEST_PASSWORD,
        companyName: 'Test Tenant',
      };

      const result = await service.register(dto);

      expect(result.user!.role).toBe(Role.ADMIN);
    });

    it('reports success when only the verification email fails, because the account exists', async () => {
      mockTenantsService.findBySlug.mockRejectedValue(new NotFoundException('Not Found'));
      mockTenantsService.createWithManager.mockResolvedValue(mockTenant);
      mockUsersService.findByEmailGlobal.mockResolvedValue(null);
      mockUsersService.createWithManager.mockResolvedValue(mockUser);

      mockMailService.queueEmailVerification.mockRejectedValue(new Error('Mail error'));

      const dto = {
        email: 'fail@example.com',
        password: TEST_PASSWORD,
        companyName: 'Fail Tenant',
      };

      await expect(service.register(dto)).resolves.toHaveProperty('accessToken', 'mock-jwt-token');
      expect(mockQueryRunner.rollbackTransaction).not.toHaveBeenCalled();
    });

    it('gives a studio with an Arabic name a usable slug', async () => {
      mockTenantsService.createWithManager.mockResolvedValue(mockTenant);
      mockUsersService.findByEmailGlobal.mockResolvedValue(null);
      mockUsersService.createWithManager.mockResolvedValue(mockUser);

      await service.register({ email: 'noor@example.com', password: TEST_PASSWORD, companyName: 'استوديو نور' });

      expect(mockTenantsService.createWithManager).toHaveBeenLastCalledWith(
        expect.anything(),
        expect.objectContaining({ slug: expect.stringMatching(/^studio-[0-9a-f]{8}$/) }),
      );
    });

    it('should throw ConflictException if user already exists', async () => {
      mockTenantsService.findBySlug.mockRejectedValue(new NotFoundException('Not Found'));
      mockTenantsService.createWithManager.mockResolvedValue(mockTenant);
      mockUsersService.findByEmailGlobal.mockResolvedValue(mockUser);

      const dto = {
        email: 'new@example.com',
        password: TEST_PASSWORD,
        companyName: 'Test Tenant',
      };
      await expect(service.register(dto)).rejects.toThrow('auth.email_already_registered');
    });

    it('should throw ConflictException if tenant/slug already exists', async () => {
      mockUsersService.findByEmailGlobal.mockResolvedValue(null);
      const error = new Error('Constraint violation') as Error & { code: string };
      error.code = '23505';
      mockTenantsService.createWithManager.mockRejectedValue(error);

      const dto = {
        email: 'new@example.com',
        password: TEST_PASSWORD,
        companyName: 'Test Tenant',
      };
      await expect(service.register(dto)).rejects.toThrow('tenants.tenant_exists_name_slug');
    });
  });

  describe('login', () => {
    it('should allow login without tenant context', async () => {
      mockUsersService.findByEmailWithMfaSecretGlobal.mockResolvedValue(mockUser);
      mockUsersService.validatePassword.mockResolvedValue(true);

      const dto = { email: 'test@example.com', password: TEST_PASSWORD };
      const result = await service.login(dto);

      expect(mockUsersService.findByEmailWithMfaSecretGlobal).toHaveBeenCalledWith('test@example.com');
      expect(result).toHaveProperty('accessToken', 'mock-jwt-token');
    });

    it('should return auth response for valid credentials', async () => {
      mockUsersService.findByEmailWithMfaSecretGlobal.mockResolvedValue(mockUser);
      mockUsersService.validatePassword.mockResolvedValue(true);

      const dto = { email: 'test@example.com', password: TEST_PASSWORD };
      const result = await service.login(dto);

      expect(result).toHaveProperty('accessToken', 'mock-jwt-token');
      expect(result).toHaveProperty('refreshToken');
      expect(result.user!.email).toBe(mockUser.email);
    });

    it('should not fail login if suspicious activity check fails', async () => {
      mockUsersService.findByEmailWithMfaSecretGlobal.mockResolvedValue(mockUser);
      mockUsersService.validatePassword.mockResolvedValue(true);
      mockSessionService.checkSuspiciousActivity.mockRejectedValue(new Error('suspicious check failed'));

      const loggerSpy = jest.spyOn((service as unknown as { logger: Logger }).logger, 'error');

      const dto = { email: 'test@example.com', password: TEST_PASSWORD };

      await expect(service.login(dto, { ipAddress: '1.2.3.4', userAgent: 'ua' })).resolves.toHaveProperty(
        'accessToken',
        'mock-jwt-token',
      );
      expect(mockTokenService.generateTokens).toHaveBeenCalled();

      // Wait for promise resolution (catch block)
      await new Promise(process.nextTick);

      expect(loggerSpy).toHaveBeenCalledWith(expect.stringContaining("suspicious_activity_check'"));
    });

    it('runs both sign-in alerts inside the studio of the user, so their emails can be queued', async () => {
      jest.mocked(TenantContextService.getTenantId).mockRestore();
      mockUsersService.findByEmailWithMfaSecretGlobal.mockResolvedValue(mockUser);
      mockUsersService.validatePassword.mockResolvedValue(true);
      const tenants: Array<string | undefined> = [];
      const recordTenant = () => {
        tenants.push(TenantContextService.getTenantId());
        return Promise.resolve();
      };
      mockSessionService.checkSuspiciousActivity.mockImplementationOnce(recordTenant);
      mockSessionService.checkNewDevice.mockImplementationOnce(recordTenant);
      mockTokenService.generateTokens.mockImplementationOnce((user, context, _rememberMe, onNewDevice) => {
        onNewDevice?.(user.id, context.userAgent, context.ipAddress);
        return Promise.resolve({ accessToken: 'mock-jwt-token', refreshToken: 'mock-refresh-token', expiresIn: 900 });
      });

      await service.login(
        { email: 'test@example.com', password: TEST_PASSWORD },
        { ipAddress: '1.2.3.4', userAgent: 'ua' },
      );

      expect(tenants).toEqual([mockUser.tenantId, mockUser.tenantId]);
    });

    it('should not fail login if new device check fails', async () => {
      mockUsersService.findByEmailWithMfaSecretGlobal.mockResolvedValue(mockUser);
      mockUsersService.validatePassword.mockResolvedValue(true);
      mockSessionService.checkNewDevice.mockRejectedValue(new Error('new device check failed'));

      const loggerSpy = jest.spyOn((service as unknown as { logger: Logger }).logger, 'error');

      mockTokenService.generateTokens.mockImplementation((_user, context, _rememberMe, onNewDevice) => {
        if (onNewDevice && context?.userAgent && context?.ipAddress) {
          // Await the catch block handling if it returns promise, but here it's fire-and-forget inside callback
          // The service code calls it and attaches .catch
          onNewDevice(_user.id, context.userAgent, context.ipAddress);
        }
        return Promise.resolve({
          accessToken: 'mock-jwt-token',
          refreshToken: 'mock-refresh-token',
          expiresIn: 900,
        });
      });

      const dto = { email: 'test@example.com', password: TEST_PASSWORD };

      await expect(service.login(dto, { ipAddress: '1.2.3.4', userAgent: 'ua' })).resolves.toHaveProperty(
        'accessToken',
        'mock-jwt-token',
      );

      expect(mockSessionService.checkNewDevice).toHaveBeenCalled();

      // Wait for promise resolution
      await new Promise(process.nextTick);

      expect(loggerSpy).toHaveBeenCalledWith(expect.stringContaining("new_device_check'"));
    });

    it('should throw UnauthorizedException for non-existent email', async () => {
      mockUsersService.findByEmailWithMfaSecretGlobal.mockResolvedValue(null);

      const dto = { email: 'notfound@example.com', password: TEST_PASSWORD };
      await expect(service.login(dto)).rejects.toThrow(UnauthorizedException);
    });

    it('should throw UnauthorizedException for incorrect password', async () => {
      mockUsersService.findByEmailWithMfaSecretGlobal.mockResolvedValue(mockUser);
      mockUsersService.validatePassword.mockResolvedValue(false);

      const dto = { email: 'test@example.com', password: TEST_WRONG_PASSWORD };
      await expect(service.login(dto)).rejects.toThrow(UnauthorizedException);
    });

    it('should throw UnauthorizedException for inactive user', async () => {
      mockUsersService.findByEmailWithMfaSecretGlobal.mockResolvedValue({
        ...mockUser,
        isActive: false,
      });

      const dto = { email: 'test@example.com', password: TEST_PASSWORD };
      await expect(service.login(dto)).rejects.toThrow(UnauthorizedException);
    });

    it('should return requiresMfa challenge if MFA is enabled but no code provided', async () => {
      mockUsersService.findByEmailWithMfaSecretGlobal.mockResolvedValue({
        ...mockUser,
        isMfaEnabled: true,
      });
      mockUsersService.validatePassword.mockResolvedValue(true);

      const dto = { email: 'mfa@example.com', password: TEST_PASSWORD };

      const result = await service.login(dto);
      expect(result).toHaveProperty('requiresMfa', true);
      expect(result).toHaveProperty('tempToken', 'test-mfa-temp-token');
      expect(result.accessToken).toBeUndefined();
    });
  });

  describe('validateUser', () => {
    it('should return user for valid payload', async () => {
      mockUsersService.findOne.mockResolvedValue(mockUser);

      const payload = {
        sub: 'test-uuid-123',
        email: 'test@example.com',
        role: Role.FIELD_STAFF,
        tenantId: 'tenant-123',
      };
      const result = await service.validateUser(payload);

      expect(result).toEqual(mockUser);
    });

    it('should throw UnauthorizedException for tenant mismatch', async () => {
      mockUsersService.findOne.mockResolvedValue(mockUser);

      const payload = {
        sub: 'test-uuid-123',
        email: 'test@example.com',
        role: Role.FIELD_STAFF,
        tenantId: 'tenant-other',
      };

      await expect(service.validateUser(payload)).rejects.toThrow(UnauthorizedException);
    });

    it('should throw UnauthorizedException for non-existent user', async () => {
      mockUsersService.findOne.mockResolvedValue(null);

      const payload = {
        sub: 'invalid-id',
        email: 'test@example.com',
        role: Role.FIELD_STAFF,
        tenantId: 'tenant-123',
      };
      await expect(service.validateUser(payload)).rejects.toThrow(UnauthorizedException);
    });
  });

  describe('logout', () => {
    it('should revoke specific token', async () => {
      await service.logout(mockUser.id, 'some-refresh-token');

      expect(mockTokenService.hashToken).toHaveBeenCalledWith('some-refresh-token');
      expect(mockTokenService.revokeToken).toHaveBeenCalledWith('mock-token-hash', mockUser.id);
    });

    it('should revoke all tokens when no specific token provided', async () => {
      await service.logout(mockUser.id);

      expect(mockTokenService.revokeAllUserTokens).toHaveBeenCalledWith(mockUser.id);
    });
  });

  describe('logoutAllSessions', () => {
    it('should revoke all active tokens', async () => {
      const result = await service.logoutAllSessions('u-1');
      expect(result).toBe(3);
    });
  });

  // The rotation rules themselves run against a real database in auth-refresh.integration.spec.ts.
  describe('refreshTokens', () => {
    const session = { id: 'rt-1', userId: mockUser.id };

    it('returns the rotated token with a fresh access token', async () => {
      mockTokenService.rotateRefreshToken.mockResolvedValue({ kind: 'ok', refreshToken: 'next', session });
      mockTransactionManager.findOne.mockResolvedValue(mockUser);

      await expect(service.refreshTokens('refresh')).resolves.toEqual({
        accessToken: 'signed-access-token',
        refreshToken: 'next',
        expiresIn: 900,
      });
      expect(mockTokenService.revokeTokenFamily).not.toHaveBeenCalled();
    });

    it('revokes the family after the transaction has ended, so the 401 cannot roll it back', async () => {
      const order: string[] = [];
      mockTokenService.rotateRefreshToken.mockImplementation(async () => {
        order.push('rotate');
        return { kind: 'reused', session };
      });
      mockTokenService.revokeTokenFamily.mockImplementation(async () => {
        order.push('revoke');
        return 1;
      });
      const dataSource = (service as unknown as { dataSource: { transaction: jest.Mock } }).dataSource;
      dataSource.transaction.mockImplementationOnce(async (work: (manager: unknown) => Promise<unknown>) => {
        const result = await work(mockTransactionManager);
        order.push('commit');
        return result;
      });

      await expect(service.refreshTokens('refresh')).rejects.toThrow(UnauthorizedException);
      expect(order).toEqual(['rotate', 'commit', 'revoke']);
    });

    it('rejects an unknown token without revoking anything', async () => {
      mockTokenService.rotateRefreshToken.mockResolvedValue({ kind: 'invalid' });
      await expect(service.refreshTokens('refresh')).rejects.toThrow(UnauthorizedException);
      expect(mockTokenService.revokeTokenFamily).not.toHaveBeenCalled();
    });
  });

  describe('getActiveSessions', () => {
    it('should return non-revoked non-expired sessions', async () => {
      const sessions = [{ id: 's1' }, { id: 's2' }];
      mockSessionService.getActiveSessions.mockResolvedValue(sessions);
      const result = await service.getActiveSessions('u-1');
      expect(mockSessionService.getActiveSessions).toHaveBeenCalledWith('u-1');
      expect(result).toEqual(sessions);
    });
  });

  describe('cleanupExpiredTokens', () => {
    it('should delete expired tokens', async () => {
      mockTokenService.cleanupExpiredTokens.mockResolvedValue(10);
      const result = await service.cleanupExpiredTokens();
      expect(result).toBe(10);
    });
  });

  describe('MFA', () => {
    it('should generate MFA secret', async () => {
      const result = await service.generateMfaSecret(mockUser as unknown as User);
      expect(result.secret).toBe('SECRET');
      expect(result.qrCodeUrl).toBeDefined();
    });

    it('should enable MFA with valid token', async () => {
      const result = await service.enableMfa(mockUser as unknown as User, '123456');
      expect(result).toHaveLength(10);
    });

    it('should throw if MFA token invalid', async () => {
      mockMfaService.enableMfa.mockRejectedValue(new UnauthorizedException('Invalid MFA code'));

      await expect(service.enableMfa(mockUser as unknown as User, '000000')).rejects.toThrow(UnauthorizedException);
    });

    it('should disable MFA', async () => {
      await service.disableMfa(mockUser as unknown as User, { password: 'x' });
      expect(mockMfaService.disableMfa).toHaveBeenCalledWith(mockUser, { password: 'x' });
    });
  });

  describe('Email Verification', () => {
    it('should verify email with valid token', async () => {
      const mockToken = {
        id: 'token-uuid',
        email: 'test@example.com',
        tokenHash: 'hashed-token',
        expiresAt: new Date(Date.now() + 100000),
        used: false,
        isExpired: () => false,
      };
      mockEmailVerificationRepository.findOne.mockResolvedValue(mockToken);
      mockUsersService.findByEmailGlobal.mockResolvedValue(mockUser);
      mockEmailVerificationRepository.save.mockResolvedValue({
        ...mockToken,
        used: true,
      });
      // This route has no signed-in tenant, and the real update() refuses to run without one.
      const runInTenant = jest.spyOn(TenantContextService, 'run');
      mockUsersService.update.mockResolvedValue(mockUser);

      const result = await service.verifyEmail('valid-token');

      expect(result).toBe(true);
      expect(runInTenant).toHaveBeenCalledWith(mockUser.tenantId, expect.any(Function));
      expect(mockUsersService.update).toHaveBeenCalledWith(mockUser.id, {
        emailVerified: true,
      });
    });

    it('leaves the token usable when verification fails, so the link can be tried again', async () => {
      mockEmailVerificationRepository.save.mockClear();
      mockEmailVerificationRepository.findOne.mockResolvedValue({
        email: 'a@b.c',
        used: false,
        isExpired: () => false,
      });
      mockUsersService.findByEmailGlobal.mockResolvedValue(mockUser);
      mockUsersService.update.mockRejectedValue(new Error('db down'));

      await expect(service.verifyEmail('valid-token')).rejects.toThrow('db down');
      expect(mockEmailVerificationRepository.save).not.toHaveBeenCalled();
    });

    it('should throw UnauthorizedException if token invalid', async () => {
      mockEmailVerificationRepository.findOne.mockResolvedValue(null);

      await expect(service.verifyEmail('invalid')).rejects.toThrow(UnauthorizedException);
    });

    it('should throw UnauthorizedException if token expired', async () => {
      const mockToken = {
        isExpired: () => true,
      };
      mockEmailVerificationRepository.findOne.mockResolvedValue(mockToken);

      await expect(service.verifyEmail('expired')).rejects.toThrow(UnauthorizedException);
    });
  });

  describe('Forgot Password', () => {
    it('should delegate to PasswordService', async () => {
      await service.forgotPassword('test@example.com');

      expect(passwordService.forgotPassword).toHaveBeenCalledWith('test@example.com');
    });
  });

  describe('Reset Password', () => {
    it('should delegate to PasswordService with logout callback', async () => {
      await service.resetPassword('valid-token', 'NewPassword123!');

      expect(passwordService.resetPassword).toHaveBeenCalledWith(
        'valid-token',
        'NewPassword123!',
        expect.any(Function),
      );
    });

    it('signs out all sessions and lifts the lockout once the password is reset', async () => {
      const clearAttempts = jest.spyOn(lockoutService, 'clearAttempts').mockResolvedValue(undefined);
      jest
        .spyOn(passwordService, 'resetPassword')
        .mockImplementation(async (_token, _password, onComplete) => onComplete?.(mockUser as unknown as User));

      await service.resetPassword('valid-token', 'NewPassword123!');

      expect(mockTokenService.revokeAllUserTokens).toHaveBeenCalledWith(mockUser.id);
      expect(clearAttempts).toHaveBeenCalledWith(mockUser.email);
    });
  });

  describe('Edge Cases', () => {
    it('should throw UnauthorizedException if user is inactive in validateUser', async () => {
      const inactiveUser = { ...mockUser, isActive: false };
      mockUsersService.findOne.mockResolvedValue(inactiveUser);
      // Type assertion to TokenPayload (partial mock for test)
      const payload = { sub: 'u-1' } as unknown as TokenPayload;
      await expect(service.validateUser(payload)).rejects.toThrow(UnauthorizedException);
    });

    it('should throw UnauthorizedException if account is locked out', async () => {
      (lockoutService.isLockedOut as jest.Mock).mockResolvedValue({
        locked: true,
        remainingMs: 5000,
      });

      try {
        await service.login({ email: 'a@a.com', password: 'p' });
        fail('expected lockout');
      } catch (e) {
        expect(e).toBeInstanceOf(UnauthorizedException);
        expect((e as UnauthorizedException).getResponse()).toMatchObject({
          code: 'auth.account_locked_seconds',
          args: { seconds: 5 },
        });
      }
    });
  });
});
