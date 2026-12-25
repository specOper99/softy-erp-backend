import { ForbiddenException } from '@nestjs/common';
import type { TestingModule } from '@nestjs/testing';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import type { Repository } from 'typeorm';
import { TenantContextService } from '../../../common/services/tenant-context.service';
import { Profile } from '../domain/entities/profile.entity';
import { ProfileRepository } from './profile.repository';

describe('ProfileRepository', () => {
  let repository: ProfileRepository;
  let mockTypeOrmRepository: Repository<Profile>;
  let whereMock: jest.Mock;
  let andWhereMock: jest.Mock;

  beforeEach(async () => {
    whereMock = jest.fn().mockReturnThis();
    andWhereMock = jest.fn().mockReturnThis();

    mockTypeOrmRepository = {
      find: jest.fn(),
      findOne: jest.fn(),
      count: jest.fn(),
      createQueryBuilder: jest.fn(() => ({
        where: whereMock,
        andWhere: andWhereMock,
      })),
      softRemove: jest.fn(),
      remove: jest.fn(),
      metadata: { name: 'Profile', deleteDateColumn: { propertyName: 'deletedAt' } },
    } as unknown as Repository<Profile>;

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ProfileRepository,
        {
          provide: getRepositoryToken(Profile),
          useValue: mockTypeOrmRepository,
        },
      ],
    }).compile();

    repository = module.get<ProfileRepository>(ProfileRepository);

    // Mock Tenant Context
    jest.spyOn(TenantContextService, 'getTenantIdOrThrow').mockReturnValue('tenant-1');
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('should be defined', () => {
    expect(repository).toBeDefined();
  });

  it('should create query builder with tenant filter', () => {
    repository.createQueryBuilder('p');
    expect(mockTypeOrmRepository.createQueryBuilder).toHaveBeenCalledWith('p');
    expect(whereMock).toHaveBeenCalledWith('p.tenantId = :tenantId', { tenantId: 'tenant-1' });
  });

  describe('softRemove', () => {
    it('should soft remove entity with matching tenant', async () => {
      const entity = { tenantId: 'tenant-1' } as Profile;
      (mockTypeOrmRepository.softRemove as jest.Mock).mockResolvedValue(entity);

      await repository.softRemove(entity);

      expect(mockTypeOrmRepository.softRemove).toHaveBeenCalledWith(entity);
    });

    it('should throw exception if tenant mismatch (soft remove)', async () => {
      const entity = { tenantId: 'tenant-2' } as Profile;
      await expect(repository.softRemove(entity)).rejects.toThrow(ForbiddenException);
    });
  });

  describe('remove', () => {
    it('should remove entity with matching tenant', async () => {
      const entity = { tenantId: 'tenant-1' } as Profile;
      // Hack to make instanceof work if needed, or just skip if we can't easily mock class
      // If the code uses `instanceof Profile`, we must provide a Profile instance.
      Object.setPrototypeOf(entity, Profile.prototype);

      (mockTypeOrmRepository.remove as jest.Mock).mockResolvedValue(entity);

      await repository.remove(entity);

      expect(mockTypeOrmRepository.remove).toHaveBeenCalledWith(entity);
    });

    it('should throw exception if tenant mismatch (remove)', async () => {
      const entity = { tenantId: 'tenant-2' } as Profile;
      Object.setPrototypeOf(entity, Profile.prototype);
      await expect(repository.remove(entity)).rejects.toThrow(ForbiddenException);
    });
  });
});
