import type { TestingModule } from '@nestjs/testing';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import type { Repository, SelectQueryBuilder } from 'typeorm';
import { TenantContextService } from '../../../common/services/tenant-context.service';
import { User } from '../domain/entities/user.entity';
import { UserRepository } from './user.repository';

describe('UserRepository', () => {
  let repository: UserRepository;
  let mockTypeOrmRepository: jest.Mocked<Repository<User>>;

  beforeEach(async () => {
    mockTypeOrmRepository = {
      find: jest.fn(),
      findOne: jest.fn(),
      count: jest.fn(),
      update: jest.fn().mockResolvedValue({ affected: 1, raw: [], generatedMaps: [] }),
      createQueryBuilder: jest.fn(),
    } as unknown as jest.Mocked<Repository<User>>;

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        UserRepository,
        {
          provide: getRepositoryToken(User),
          useValue: mockTypeOrmRepository,
        },
      ],
    }).compile();

    repository = module.get<UserRepository>(UserRepository);
  });

  it('should be defined', () => {
    expect(repository).toBeDefined();
  });

  describe('auth bootstrap global helpers', () => {
    const mockEmailMatches = (matches: Array<Partial<User>>) => {
      const qb = {
        addSelect: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        orderBy: jest.fn().mockReturnThis(),
        getMany: jest.fn().mockResolvedValue(matches),
      };
      mockTypeOrmRepository.createQueryBuilder.mockReturnValue(qb as unknown as SelectQueryBuilder<User>);
      return qb;
    };

    it('findByEmailGlobal ignores letter case, so mixed-case accounts can sign in and reset passwords', async () => {
      const user = { id: 'u1', email: 'Bob@Studio.com' };
      const qb = mockEmailMatches([user]);

      await expect(repository.findByEmailGlobal('bob@studio.com ')).resolves.toBe(user);
      expect(qb.andWhere).toHaveBeenCalledWith('LOWER(user.email) = :normalizedEmail', {
        normalizedEmail: 'bob@studio.com',
      });
    });

    it('findByEmailGlobal prefers the exact spelling when two accounts differ only by case', async () => {
      const lower = { id: 'u1', email: 'bob@studio.com' };
      const mixed = { id: 'u2', email: 'Bob@studio.com' };
      mockEmailMatches([lower, mixed]);
      await expect(repository.findByEmailGlobal('Bob@studio.com')).resolves.toBe(mixed);
      await expect(repository.findByEmailGlobal('BOB@studio.com')).resolves.toBe(lower);
    });

    it('findByEmailGlobal returns null for an unknown email', async () => {
      mockEmailMatches([]);
      await expect(repository.findByEmailGlobal('nobody@studio.com')).resolves.toBeNull();
    });

    it('findByEmailWithMfaSecretGlobal selects mfaSecret without tenant filter', async () => {
      const qb = mockEmailMatches([{ id: 'u1', email: 'a@b.com', mfaSecret: 'secret' }]);

      const result = await repository.findByEmailWithMfaSecretGlobal('a@b.com');

      expect(result?.mfaSecret).toBe('secret');
      expect(qb.addSelect).toHaveBeenCalledWith('user.mfaSecret');
      expect(qb.andWhere).toHaveBeenCalledTimes(1);
    });

    it('findByEmailInTenant stays inside the tenant', async () => {
      const qb = mockEmailMatches([]);
      await TenantContextService.run('t1', () => repository.findByEmailInTenant('a@b.com', 't1'));
      expect(qb.andWhere).toHaveBeenCalledWith('user.tenantId = :lookupTenantId', { lookupTenantId: 't1' });
    });

    it('findByIdWithRecoveryCodesGlobal selects recovery codes without tenant filter', async () => {
      const qb = {
        addSelect: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        getOne: jest.fn().mockResolvedValue({ id: 'u1', mfaRecoveryCodes: ['c1'] }),
      };
      mockTypeOrmRepository.createQueryBuilder.mockReturnValue(qb as unknown as SelectQueryBuilder<User>);

      const result = await repository.findByIdWithRecoveryCodesGlobal('u1');

      expect(result?.mfaRecoveryCodes).toEqual(['c1']);
      expect(qb.addSelect).toHaveBeenCalledWith('user.mfaRecoveryCodes');
      expect(qb.andWhere).toHaveBeenCalledWith('user.id = :userId', { userId: 'u1' });
    });

    it('updatePasswordHashGlobal updates by id only', async () => {
      await repository.updatePasswordHashGlobal('u1', 'new-hash');
      expect(mockTypeOrmRepository.update).toHaveBeenCalledWith({ id: 'u1' }, { passwordHash: 'new-hash' });
    });
  });
});
