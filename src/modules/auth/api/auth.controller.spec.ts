import { BadRequestException } from '@nestjs/common';
import type { TestingModule } from '@nestjs/testing';
import { Test } from '@nestjs/testing';
import { ThrottlerModule } from '@nestjs/throttler';
import type { Request } from 'express';
import { I18nService } from '../../../common/i18n';
import type { User } from '../../users/domain/entities/user.entity';
import { Role } from '../../users/domain/enums/role.enum';
import { AuthController } from './auth.controller';
import { AuthService } from '../application/auth.service';
import type { LogoutDto } from './dto';
import { TEST_SECRETS } from '../../../../test/secrets';

const FIXTURE_PASSWORD = TEST_SECRETS.PASSWORD;

describe('AuthController', () => {
  let controller: AuthController;
  let authService: AuthService;

  const mockAuthResponse = {
    accessToken: 'access',
    refreshToken: 'refresh',
    user: { id: 'uuid', email: 'test@example.com', role: Role.ADMIN },
  };

  const mockUser = {
    id: 'uuid',
    email: 'admin@example.com',
    role: Role.ADMIN,
    isActive: true,
  } as User;
  const mockRequest = { headers: { 'user-agent': 'test-agent' } } as unknown as Request;
  const mockIp = '127.0.0.1';

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      imports: [
        ThrottlerModule.forRoot([
          {
            name: 'default',
            ttl: 60_000,
            limit: 1_000,
          },
        ]),
      ],
      controllers: [AuthController],
      providers: [
        {
          provide: AuthService,
          useValue: {
            register: jest.fn().mockResolvedValue(mockAuthResponse),
            login: jest.fn().mockResolvedValue(mockAuthResponse),
            refreshTokens: jest.fn().mockResolvedValue(mockAuthResponse),
            logout: jest.fn().mockResolvedValue(undefined),
            logoutAllSessions: jest.fn().mockResolvedValue(1),
            getActiveSessions: jest.fn().mockResolvedValue([]),
            validateUser: jest.fn().mockResolvedValue(mockUser),
            getCurrentUserProfile: jest.fn().mockResolvedValue({
              id: mockUser.id,
              email: mockUser.email,
              role: mockUser.role,
              isActive: mockUser.isActive,
              isMfaEnabled: false,
              tenantId: 'tenant-123',
              tenantSlug: 'test-tenant',
            }),
          },
        },
        {
          provide: I18nService,
          useValue: {
            translate: jest.fn().mockImplementation((key: string) => key),
          },
        },
      ],
    }).compile();

    controller = module.get<AuthController>(AuthController);
    authService = module.get<AuthService>(AuthService);
  });

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });

  describe('register', () => {
    it('should call authService.register', async () => {
      const dto = {
        email: 'test@example.com',
        password: FIXTURE_PASSWORD,
        companyName: 'Test Co',
      };
      const result = await controller.register(dto, mockRequest, mockIp);
      expect(authService.register).toHaveBeenCalledWith(dto, {
        userAgent: 'test-agent',
        ipAddress: mockIp,
      });
      expect(result).toEqual(mockAuthResponse);
    });

    it('should handle missing user-agent', async () => {
      const dto = {
        email: 'test@example.com',
        password: FIXTURE_PASSWORD,
        companyName: 'Test Co',
      };
      const req = { headers: {} } as unknown as Request;
      await controller.register(dto, req, mockIp);
      expect(authService.register).toHaveBeenCalledWith(dto, {
        userAgent: undefined,
        ipAddress: mockIp,
      });
    });
    it('should propagate errors', async () => {
      const dto = {
        email: 'test@example.com',
        password: FIXTURE_PASSWORD,
        companyName: 'c',
      };
      (authService.register as jest.Mock).mockRejectedValue(new Error('Service Error'));
      await expect(controller.register(dto, mockRequest, mockIp)).rejects.toThrow('Service Error');
    });
  });

  describe('login', () => {
    it('should call authService.login', async () => {
      const dto = { email: 'test@example.com', password: FIXTURE_PASSWORD };
      const result = await controller.login(dto, mockRequest, mockIp);
      expect(authService.login).toHaveBeenCalledWith(dto, {
        userAgent: 'test-agent',
        ipAddress: mockIp,
      });
      expect(result).toEqual(mockAuthResponse);
    });

    it('should propagate errors', async () => {
      const dto = { email: 'test@example.com', password: FIXTURE_PASSWORD };
      (authService.login as jest.Mock).mockRejectedValue(new Error('Login Failed'));
      await expect(controller.login(dto, mockRequest, mockIp)).rejects.toThrow('Login Failed');
    });
  });

  describe('refreshTokens', () => {
    it('should call authService.refreshTokens', async () => {
      const result = await controller.refreshTokens({ refreshToken: 'old-refresh' }, mockRequest, mockIp);
      expect(authService.refreshTokens).toHaveBeenCalledWith('old-refresh', {
        userAgent: 'test-agent',
        ipAddress: mockIp,
      });
      expect(result).toEqual(mockAuthResponse);
    });

    it('should propagate errors', async () => {
      (authService.refreshTokens as jest.Mock).mockRejectedValue(new Error('Refresh Failed'));
      await expect(controller.refreshTokens({ refreshToken: 'old' }, mockRequest, mockIp)).rejects.toThrow(
        'Refresh Failed',
      );
    });
  });

  describe('logout', () => {
    it('should call authService.logout', async () => {
      await controller.logout(mockUser, { refreshToken: 'token' }, mockRequest);
      expect(authService.logout).toHaveBeenCalledWith(mockUser.id, 'token', undefined);
    });

    it('should throw BadRequestException when refreshToken missing and allSessions not true', async () => {
      await expect(controller.logout(mockUser, {} as LogoutDto, mockRequest)).rejects.toThrow(BadRequestException);
    });

    it('should call authService.logoutAllSessions if allSessions is true', async () => {
      await controller.logout(mockUser, { allSessions: true }, mockRequest);
      expect(authService.logoutAllSessions).toHaveBeenCalledWith(mockUser.id);
    });

    it('should propagate errors', async () => {
      (authService.logout as jest.Mock).mockRejectedValue(new Error('Logout Failed'));
      await expect(controller.logout(mockUser, { refreshToken: 't' }, mockRequest)).rejects.toThrow('Logout Failed');
    });
  });

  describe('getSessions', () => {
    it('should return active sessions', async () => {
      const result = await controller.getSessions(mockUser, mockRequest);
      expect(authService.getActiveSessions).toHaveBeenCalledWith(mockUser.id);
      expect(result).toEqual([]);
    });
  });

  describe('getCurrentUser', () => {
    it('should return simplified user object', async () => {
      const result = await controller.getCurrentUser(mockUser);
      expect(result.email).toBe(mockUser.email);
      expect(result.tenantSlug).toBe('test-tenant');
    });
  });
  describe('getSessions', () => {
    it('should return active sessions', async () => {
      const mockSession = {
        id: 's1',
        userAgent: 'test',
        ipAddress: '127.0.0.1',
        createdAt: new Date(),
        lastUsedAt: new Date(),
        toSessionInfo: jest.fn().mockReturnValue({ id: 's1' }),
      };
      (authService.getActiveSessions as jest.Mock).mockResolvedValue([mockSession]);
      const request = { tokenClaims: { sessionId: 's1' } } as never;
      const result = await controller.getSessions({ id: 'u-1' } as User, request);
      expect(result).toHaveLength(1);
      expect(result[0]).toMatchObject({ id: 's1', isCurrent: true });
    });
  });
});
