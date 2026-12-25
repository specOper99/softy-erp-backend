import type { TestingModule } from '@nestjs/testing';
import { Test } from '@nestjs/testing';
import { CacheUtilsService } from '../../../common/cache/cache-utils.service';
import { PasswordHashService } from '../../../common/services/password-hash.service';
import type { User } from '../../users/domain/entities/user.entity';
import { UsersService } from '../../users/application/users.service';
import type { MfaProofDto } from '../api/dto';
import { MfaService } from './mfa.service';

jest.mock('qrcode', () => ({
  toDataURL: jest.fn().mockResolvedValue('data:image/png;base64,mockcode'),
}));

jest.mock('otpauth', () => ({
  Secret: class MockSecret {
    base32: string;
    constructor({ size: _size }: { size?: number } = {}) {
      this.base32 = 'MOCK_SECRET_BASE32';
    }
    static fromBase32(str: string) {
      const secret = new MockSecret();
      secret.base32 = str;
      return secret;
    }
  },
  TOTP: jest.fn().mockImplementation(({ secret, ...opts }) => {
    const secretBase32 = secret.base32 || secret;
    return {
      toString: () => `otpauth://totp/${opts.issuer}:${opts.label}?secret=${secretBase32}`,
      validate: ({ token, window: _window }: { token: string; window?: number }) => {
        // Return 0 (valid within window) for token '123456', null otherwise
        return token === '123456' ? 0 : null;
      },
    };
  }),
}));

describe('MfaService', () => {
  let service: MfaService;
  let usersService: jest.Mocked<UsersService>;
  const cache = new Map<string, unknown>();

  const mockUser = {
    id: 'user-1',
    email: 'test@example.com',
    tenantId: 'tenant-1',
    mfaSecret: 'secret',
  } as User;

  beforeEach(async () => {
    cache.clear();
    const mockUsersService = {
      updateMfaSecret: jest.fn(),
      findByIdWithMfaSecret: jest.fn(),
      validatePassword: jest.fn(),
      updateMfaRecoveryCodes: jest.fn(),
      findByIdWithRecoveryCodes: jest.fn(),
    };

    const mockPasswordHashService = {
      hash: jest.fn().mockImplementation((password: string) => Promise.resolve(`argon2id$${password}_hashed`)),
      verify: jest.fn().mockResolvedValue(true),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        MfaService,
        {
          provide: UsersService,
          useValue: mockUsersService,
        },
        {
          provide: PasswordHashService,
          useValue: mockPasswordHashService,
        },
        {
          provide: CacheUtilsService,
          useValue: {
            get: jest.fn(async (key: string) => cache.get(key)),
            set: jest.fn(async (key: string, value: unknown) => void cache.set(key, value)),
            del: jest.fn(async (key: string) => void cache.delete(key)),
          },
        },
      ],
    }).compile();

    service = module.get<MfaService>(MfaService);
    usersService = module.get(UsersService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  const enabledUser = { ...mockUser, isMfaEnabled: true } as User;

  describe('enrolment', () => {
    it('keeps the new secret pending until a code confirms it', async () => {
      const result = await service.generateMfaSecret(mockUser);
      expect(result).toEqual({ secret: 'MOCK_SECRET_BASE32', qrCodeUrl: expect.any(String) });
      expect(usersService.updateMfaSecret).not.toHaveBeenCalled();

      await expect(service.enableMfa(mockUser, '000000')).rejects.toThrow('auth.invalid_mfa_code');
      expect(usersService.updateMfaSecret).not.toHaveBeenCalled();

      await expect(service.enableMfa(mockUser, '123456')).resolves.toHaveLength(10);
      expect(usersService.updateMfaSecret).toHaveBeenCalledWith(mockUser.id, 'MOCK_SECRET_BASE32', true);
    });

    it('asks to start over when no setup is pending', async () => {
      await expect(service.enableMfa(mockUser, '123456')).rejects.toThrow('auth.mfa_setup_not_started');
    });

    it('finishes a setup that was started before secrets were kept pending', async () => {
      usersService.findByIdWithMfaSecret.mockResolvedValue({ ...mockUser, mfaSecret: 'OLD_PENDING' } as User);
      await service.enableMfa(mockUser, '123456');
      expect(usersService.updateMfaSecret).toHaveBeenCalledWith(mockUser.id, 'OLD_PENDING', true);
    });
  });

  describe.each<[string, (proof?: MfaProofDto) => Promise<unknown>]>([
    ['new recovery codes', (proof) => service.regenerateRecoveryCodes(enabledUser, proof)],
    ['re-enrol', (proof?: MfaProofDto) => service.generateMfaSecret(enabledUser, proof)],
    ['disable', (proof?: MfaProofDto) => service.disableMfa(enabledUser, proof)],
  ])('%s while MFA is on', (_name, act) => {
    beforeEach(() => {
      usersService.findByIdWithMfaSecret.mockResolvedValue({ ...enabledUser, mfaSecret: 'CURRENT' } as User);
      usersService.validatePassword.mockImplementation(async (_user, password) => password === 'right');
    });

    it.each([
      ['nothing', undefined, 'auth.mfa_proof_required'],
      ['an empty body', {}, 'auth.mfa_proof_required'],
      ['a wrong password', { password: 'wrong' }, 'auth.incorrect_password'],
      ['a wrong code', { code: '000000' }, 'auth.invalid_mfa_code'],
    ])('is refused with %s, as a 400 that does not end the session', async (_proof, proof, message) => {
      await expect(act(proof)).rejects.toMatchObject({ message, status: 400 });
      expect(usersService.updateMfaSecret).not.toHaveBeenCalled();
      expect(usersService.updateMfaRecoveryCodes).not.toHaveBeenCalled();
      expect(cache.size).toBe(0);
    });

    it.each([[{ password: 'right' }], [{ code: '123456' }]])('is allowed with %j', async (proof) => {
      await expect(act(proof)).resolves.not.toThrow();
    });
  });

  it('disable clears the secret and the recovery codes', async () => {
    usersService.findByIdWithMfaSecret.mockResolvedValue({ ...enabledUser, mfaSecret: 'CURRENT' } as User);
    await service.disableMfa(enabledUser, { code: '123456' });
    expect(usersService.updateMfaSecret).toHaveBeenCalledWith(mockUser.id, null, false);
    expect(usersService.updateMfaRecoveryCodes).toHaveBeenCalledWith(mockUser.id, []);
  });

  describe('generateRecoveryCodes', () => {
    it('should generate and hash recovery codes', async () => {
      const codes = await service.generateRecoveryCodes(mockUser);
      expect(codes).toHaveLength(10);
      expect(usersService.updateMfaRecoveryCodes).toHaveBeenCalled();

      // Verify hashing happens - now uses Argon2id instead of bcrypt
      const callArgs = usersService.updateMfaRecoveryCodes.mock.calls[0];
      expect(callArgs).toBeDefined();
      expect(callArgs![0]).toBe(mockUser.id);
      expect(Array.isArray(callArgs![1])).toBe(true);
      expect(callArgs![1]).toHaveLength(10);
      // Hashes should be different from plain text (Argon2id hashed)
      expect(callArgs![1][0]).not.toBe(codes[0]);
    });
  });
});
