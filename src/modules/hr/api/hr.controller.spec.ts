import { ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { TestingModule } from '@nestjs/testing';
import { Test } from '@nestjs/testing';
import { StaffConflictService } from '../../bookings/application/staff-conflict.service';
import { MfaRequiredGuard } from '../../auth/infrastructure/guards/mfa-required.guard';
import { TenantsService } from '../../tenants/application/tenants.service';
import type { User } from '../../users/domain/entities/user.entity';
import { Role } from '../../users/domain/enums/role.enum';
import type { AvailabilityQueryDto, CreateProfileDto, CreateStaffDto, ProfileFilterDto, UpdateProfileDto } from './dto';
import { HrService } from '../application/hr.service';
import { PayrollService } from '../application/payroll.service';
import { HrController } from './hr.controller';

describe('HrController', () => {
  let controller: HrController;
  let service: HrService;
  let payrollService: PayrollService;

  const mockProfile = { id: 'uuid', firstName: 'John' };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      controllers: [HrController],
      providers: [
        {
          provide: HrService,
          useValue: {
            createProfile: jest.fn().mockResolvedValue(mockProfile),
            createStaff: jest.fn().mockResolvedValue({ userId: 'user-1', profileId: 'profile-1' }),
            findAllProfiles: jest.fn().mockResolvedValue([mockProfile]),
            findAllProfilesWithFilters: jest.fn().mockResolvedValue({ data: [mockProfile], meta: {} }),
            findProfileById: jest.fn().mockResolvedValue(mockProfile),
            findProfileByUserId: jest.fn().mockResolvedValue(mockProfile),
            updateProfile: jest.fn().mockResolvedValue(mockProfile),
            deleteProfile: jest.fn().mockResolvedValue(undefined),
            restoreProfile: jest.fn().mockResolvedValue(mockProfile),
            getAvailabilityWindows: jest.fn().mockResolvedValue([]),
          },
        },
        {
          provide: PayrollService,
          useValue: {
            runPayroll: jest.fn().mockResolvedValue({ success: true }),
            getPayrollHistory: jest.fn().mockResolvedValue([]),
            listAwaitingTransferPayouts: jest.fn().mockResolvedValue([]),
            confirmManualBankTransfer: jest.fn().mockResolvedValue({ id: 'payout-1', status: 'COMPLETED' }),
          },
        },
        {
          provide: TenantsService,
          useValue: {
            findOne: jest.fn().mockResolvedValue({ subscriptionPlan: 'PRO' }),
          },
        },
        {
          provide: StaffConflictService,
          useValue: {
            checkPackageStaffAvailability: jest.fn().mockResolvedValue({ available: true, conflicts: [] }),
          },
        },
        Reflector,
      ],
    })
      .overrideGuard(MfaRequiredGuard)
      .useValue({ canActivate: () => true })
      .compile();

    controller = module.get<HrController>(HrController);
    service = module.get<HrService>(HrService);
    payrollService = module.get<PayrollService>(PayrollService);
  });

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });

  describe('createProfile', () => {
    it('should call service.createProfile', async () => {
      const dto = { firstName: 'Jane' } as CreateProfileDto;
      await controller.createProfile(dto);
      expect(service.createProfile).toHaveBeenCalledWith(dto);
    });
  });

  describe('findAllProfilesWithFilters', () => {
    it('should call service.findAllProfilesWithFilters', async () => {
      const query = {} as ProfileFilterDto;
      await controller.findAllProfilesWithFilters(query);
      expect(service.findAllProfilesWithFilters).toHaveBeenCalledWith(query);
    });
  });

  describe('createStaff', () => {
    it('should call service.createStaff', async () => {
      const dto = {
        user: { email: 'staff@studio.example', password: 'StrongPassw0rd!' },
        profile: { baseSalary: 1000 },
      } as CreateStaffDto;
      await controller.createStaff(dto);
      expect(service.createStaff).toHaveBeenCalledWith(dto);
    });
  });

  describe('findOne', () => {
    it('should call service.findProfileById', async () => {
      await controller.findOne('uuid');
      expect(service.findProfileById).toHaveBeenCalledWith('uuid');
    });
  });

  describe('findByUserId', () => {
    it('should call service.findProfileByUserId', async () => {
      await controller.findByUserId('u-uuid');
      expect(service.findProfileByUserId).toHaveBeenCalledWith('u-uuid');
    });
  });

  describe('update', () => {
    it('should call service.updateProfile', async () => {
      const dto = { firstName: 'Updated' } as UpdateProfileDto;
      await controller.update('uuid', dto);
      expect(service.updateProfile).toHaveBeenCalledWith('uuid', dto);
    });
  });

  describe('remove', () => {
    it('should call service.deleteProfile', async () => {
      const user = { id: 'admin-user-id', role: Role.ADMIN } as User;
      await controller.remove('uuid', user);
      expect(service.deleteProfile).toHaveBeenCalledWith('uuid', 'admin-user-id');
    });
  });

  describe('runPayroll', () => {
    it('should call service.runPayroll', async () => {
      await controller.runPayroll();
      expect(payrollService.runPayroll).toHaveBeenCalled();
    });

    it('should pass explicit month and year payload to payroll service', async () => {
      const dto = { month: 2, year: 2026 };

      await controller.runPayroll(dto);

      expect(payrollService.runPayroll).toHaveBeenCalledWith(dto);
    });
  });

  describe('getAvailability', () => {
    it('should call service.getAvailabilityWindows', async () => {
      const query = {
        start: '2026-03-01T00:00:00.000Z',
        end: '2026-03-31T23:59:59.999Z',
      } as AvailabilityQueryDto;
      const user = { id: 'ops-user-id', role: Role.OPS_MANAGER } as User;

      await controller.getAvailability(query, user);

      expect(service.getAvailabilityWindows).toHaveBeenCalledWith(query);
    });

    it('should throw forbidden for field staff requesting another userId', async () => {
      const query = {
        start: '2026-03-01T00:00:00.000Z',
        end: '2026-03-31T23:59:59.999Z',
        userId: 'someone-else',
      } as AvailabilityQueryDto;
      const user = { id: 'field-user-id', role: Role.FIELD_STAFF } as User;

      expect(() => controller.getAvailability(query, user)).toThrow(ForbiddenException);
      expect(service.getAvailabilityWindows).not.toHaveBeenCalled();
    });
  });
});
