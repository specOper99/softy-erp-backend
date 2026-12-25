import { ForbiddenException, ValidationPipe } from '@nestjs/common';
import type { TestingModule } from '@nestjs/testing';
import { Test } from '@nestjs/testing';
import { TenantContextService } from '../../../common/services/tenant-context.service';
import type { CreateTenantDto } from './dto/create-tenant.dto';
import { UpdateStudioTenantDto } from './dto/update-tenant.dto';
import { TenantsController } from './tenants.controller';
import { MfaRequiredGuard } from '../../auth/infrastructure/guards/mfa-required.guard';
import { TenantsService } from '../application/tenants.service';

describe('TenantsController', () => {
  let controller: TenantsController;
  let service: TenantsService;

  const mockTenant = {
    id: 'tenant-123',
    name: 'Test Tenant',
    slug: 'test-tenant',
    createdAt: new Date(),
    updatedAt: new Date(),
    subscriptionPlan: 'FREE',
    status: 'ACTIVE',
    baseCurrency: 'IQD',
    timezone: 'Asia/Baghdad',
  };
  const storedTenant = {
    ...mockTenant,
    stripeCustomerId: 'cus_1',
    billingEmail: 'billing@studio.test',
    mrr: 10,
    riskScore: 0.4,
    suspensionReason: 'late payment',
  };

  const mockService = {
    create: jest.fn().mockResolvedValue(storedTenant),
    findAll: jest.fn().mockResolvedValue([mockTenant]),
    findOne: jest.fn().mockResolvedValue(storedTenant),
    update: jest.fn().mockResolvedValue(storedTenant),
    remove: jest.fn().mockResolvedValue(undefined),
  };

  beforeEach(async () => {
    jest.spyOn(TenantContextService, 'getTenantId').mockReturnValue('tenant-123');

    const module: TestingModule = await Test.createTestingModule({
      controllers: [TenantsController],
      providers: [
        {
          provide: TenantsService,
          useValue: mockService,
        },
      ],
    })
      .overrideGuard(MfaRequiredGuard)
      .useValue({ canActivate: () => true })
      .compile();

    controller = module.get<TenantsController>(TenantsController);
    service = module.get<TenantsService>(TenantsService);
  });

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });

  describe('create', () => {
    it('should reject tenant creation', () => {
      const createDto: CreateTenantDto = {
        name: 'Test Tenant',
        slug: 'test-tenant',
      };

      expect(() => controller.create(createDto)).toThrow(ForbiddenException);
    });
  });

  describe('findAll', () => {
    it('should return an array of tenants', async () => {
      const result = await controller.findAll();
      expect(service.findOne).toHaveBeenCalledWith('tenant-123');
      expect(result).toEqual([mockTenant]);
    });
  });

  describe('findOne', () => {
    it('should return a tenant', async () => {
      const result = await controller.findOne('tenant-123');
      expect(service.findOne).toHaveBeenCalledWith('tenant-123');
      expect(result).toEqual(mockTenant);
    });

    it('should reject cross-tenant access', async () => {
      await expect(controller.findOne('other-tenant')).rejects.toThrow(ForbiddenException);
    });
  });

  describe('update', () => {
    it('should update a tenant', async () => {
      const updateDto: UpdateStudioTenantDto = { name: 'Updated Tenant' };
      const result = await controller.update('tenant-123', updateDto);
      expect(service.update).toHaveBeenCalledWith('tenant-123', updateDto);
      expect(result).toEqual(mockTenant);
    });

    it.each([
      { subscriptionPlan: 'ENTERPRISE' },
      { slug: 'other' },
      { parentTenantId: '4f0f8f0e-5b7b-4c8e-9a53-0b6f7d5b1a11' },
      { quotas: { max_users: 999 } },
    ])('refuses %j, which only the platform may change', async (body) => {
      const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true });
      await expect(pipe.transform(body, { type: 'body', metatype: UpdateStudioTenantDto })).rejects.toThrow();
    });

    it('should reject cross-tenant updates', async () => {
      const updateDto: UpdateStudioTenantDto = { name: 'Updated Tenant' };
      await expect(controller.update('other-tenant', updateDto)).rejects.toThrow(ForbiddenException);
    });
  });

  describe('remove', () => {
    it('should reject tenant deletion', () => {
      expect(() => controller.remove('tenant-123')).toThrow(ForbiddenException);
    });
  });
});
