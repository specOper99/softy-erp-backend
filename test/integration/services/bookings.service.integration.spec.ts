import { ConfigService } from '@nestjs/config';
import { EventBus } from '@nestjs/cqrs';
import type { TestingModule } from '@nestjs/testing';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { randomUUID } from 'node:crypto';
import type { Repository } from 'typeorm';
import { DataSource } from 'typeorm';
import { AvailabilityCacheOwnerService } from '../../../src/common/cache/availability-cache-owner.service';
import { CacheUtilsService } from '../../../src/common/cache/cache-utils.service';
import { FlagsService } from '../../../src/common/flags/flags.service';
import { ExportService } from '../../../src/common/services/export.service';
import { MetricsFactory } from '../../../src/common/services/metrics.factory';
import { TenantContextService } from '../../../src/common/services/tenant-context.service';
import { AuditService } from '../../../src/modules/audit/application/audit.service';
import { Booking } from '../../../src/modules/bookings/domain/entities/booking.entity';
import { Client } from '../../../src/modules/clients/domain/entities/client.entity';
import { BookingStatus } from '../../../src/modules/bookings/domain/enums/booking-status.enum';
import { ProcessingType } from '../../../src/modules/bookings/domain/entities/processing-type.entity';
import { ProcessingTypeRepository } from '../../../src/modules/bookings/infrastructure/processing-type.repository';
import { BookingRepository } from '../../../src/modules/bookings/infrastructure/booking.repository';
import { BookingStateMachineService } from '../../../src/modules/bookings/application/booking-state-machine.service';
import { BookingsPricingService } from '../../../src/modules/bookings/application/bookings-pricing.service';
import { BookingsService } from '../../../src/modules/bookings/application/bookings.service';
import { StaffConflictService } from '../../../src/modules/bookings/application/staff-conflict.service';
import { ServicePackage } from '../../../src/modules/catalog/domain/entities/service-package.entity';
import { CatalogService } from '../../../src/modules/catalog/application/catalog.service';
import { DashboardGateway } from '../../../src/modules/dashboard/api/dashboard.gateway';
import { FinanceService } from '../../../src/modules/finance/application/finance.service';
import { createTestDataSource } from '../../utils/create-test-datasource';
import { resetDatabase } from '../../utils/reset-database';

describe('BookingsService Integration Tests', () => {
  let module: TestingModule;
  let service: BookingsService;
  let dataSource: DataSource;
  let bookingRepository: Repository<Booking>;
  let clientRepository: Repository<Client>;
  let packageRepository: Repository<ServicePackage>;

  const tenant1 = randomUUID();

  const getFutureDate = (daysAhead: number): string => {
    const date = new Date();
    date.setDate(date.getDate() + daysAhead);
    return date.toISOString();
  };

  beforeAll(async () => {
    dataSource = await createTestDataSource().initialize();

    bookingRepository = dataSource.getRepository(Booking);
    clientRepository = dataSource.getRepository(Client);
    packageRepository = dataSource.getRepository(ServicePackage);

    // Create test module with real repositories
    module = await Test.createTestingModule({
      providers: [
        BookingsService,
        {
          provide: BookingRepository,
          useValue: new BookingRepository(bookingRepository),
        },
        BookingsPricingService,
        {
          provide: ProcessingTypeRepository,
          useValue: new ProcessingTypeRepository(dataSource.getRepository(ProcessingType)),
        },
        {
          provide: getRepositoryToken(Client),
          useValue: clientRepository,
        },
        {
          provide: getRepositoryToken(ServicePackage),
          useValue: packageRepository,
        },
        {
          provide: FinanceService,
          useValue: {
            createTransaction: jest.fn().mockResolvedValue({ id: randomUUID() }),
          },
        },
        {
          provide: AuditService,
          useValue: {
            log: jest.fn().mockResolvedValue(undefined),
          },
        },
        {
          provide: CatalogService,
          useValue: {
            findPackageById: jest.fn().mockImplementation((id) => packageRepository.findOneBy({ id })),
          },
        },
        {
          provide: ExportService,
          useValue: {
            streamFromStream: jest.fn(),
          },
        },
        {
          provide: DashboardGateway,
          useValue: {
            broadcastMetricsUpdate: jest.fn(),
          },
        },
        {
          provide: BookingStateMachineService,
          useValue: {
            validateTransition: jest.fn(),
          },
        },
        {
          provide: DataSource,
          useValue: dataSource,
        },
        {
          provide: ConfigService,
          useValue: {
            get: jest.fn((key: string) => {
              if (key === 'MAX_TASKS_PER_BOOKING') return 50;
              return undefined;
            }),
          },
        },
        {
          provide: EventBus,
          useValue: {
            publish: jest.fn(),
          },
        },
        {
          provide: CacheUtilsService,
          useValue: {
            del: jest.fn().mockResolvedValue(undefined),
          },
        },
        {
          provide: StaffConflictService,
          useValue: {
            checkPackageStaffAvailability: jest.fn().mockResolvedValue({
              ok: true,
              requiredStaffCount: 0,
              eligibleCount: 0,
              busyCount: 0,
              availableCount: 0,
            }),
          },
        },
        {
          provide: AvailabilityCacheOwnerService,
          useValue: {
            delAvailability: jest.fn().mockResolvedValue(undefined),
            setAvailability: jest.fn().mockResolvedValue(undefined),
            getAvailability: jest.fn().mockResolvedValue(null),
            getKey: jest.fn(),
          },
        },
        {
          provide: FlagsService,
          useValue: {
            isEnabled: jest.fn().mockReturnValue(true),
          },
        },
        {
          provide: MetricsFactory,
          useValue: {
            getOrCreateCounter: jest.fn().mockReturnValue({ inc: jest.fn() }),
          },
        },
      ],
    }).compile();

    service = module.get<BookingsService>(BookingsService);
  });

  afterAll(async () => {
    await module?.close();
    await dataSource?.destroy();
  });

  beforeEach(async () => {
    await resetDatabase(dataSource, [tenant1]);

    // Mock tenant context
    jest.spyOn(TenantContextService, 'getTenantId').mockReturnValue(tenant1);
    jest.spyOn(TenantContextService, 'getTenantIdOrThrow').mockReturnValue(tenant1);
  });

  describe('create', () => {
    it('should create booking with service integration', async () => {
      // Setup test data
      const client = await clientRepository.save({
        name: 'Integration Test Client',
        email: 'integration@test.com',
        phone: '+1234567890',
        tenantId: tenant1,
      });

      const pkg = await packageRepository.save({
        name: 'Integration Test Package',
        description: 'Full service',
        price: 3000,
        tenantId: tenant1,
      });

      // Create booking through service
      const result = await service.create({
        clientId: client.id,
        packageId: pkg.id,
        eventDate: getFutureDate(30),
        notes: 'Service integration test',
      });

      expect(result).toBeDefined();
      expect(result.clientId).toBe(client.id);
      expect(result.packageId).toBe(pkg.id);
      expect(result.status).toBe(BookingStatus.DRAFT);
      expect(result.totalPrice).toBeDefined();
      expect(Number(result.totalPrice)).toBe(3000);

      // Verify database persistence
      const persisted = await bookingRepository.findOne({
        where: { id: result.id },
      });
      expect(persisted).toBeDefined();
      expect(persisted?.totalPrice).toBeDefined();
      expect(Number(persisted?.totalPrice)).toBe(3000);
    });

    it('should enforce tenant isolation in service layer', async () => {
      const tenant2 = randomUUID();

      // Create package for tenant2
      const pkg = await packageRepository.save({
        name: 'Tenant 2 Package',
        description: 'Different tenant',
        price: 5000,
        tenantId: tenant2,
      });

      const client = await clientRepository.save({
        name: 'Tenant 1 Client',
        email: 'tenant1@test.com',
        phone: '+1234567890',
        tenantId: tenant1,
      });

      // Attempt to create booking with cross-tenant package
      await expect(
        service.create({
          clientId: client.id,
          packageId: pkg.id,
          eventDate: getFutureDate(30),
        }),
      ).rejects.toThrow();
    });
  });

  describe('findOne with relations', () => {
    it('should load all relations correctly', async () => {
      const client = await clientRepository.save({
        name: 'Test Client',
        email: 'test@example.com',
        phone: '+1234567890',
        tenantId: tenant1,
      });

      const pkg = await packageRepository.save({
        name: 'Premium Package',
        description: 'All inclusive',
        price: 10000,
        tenantId: tenant1,
      });

      const booking = await bookingRepository.save({
        clientId: client.id,
        packageId: pkg.id,
        eventDate: getFutureDate(45),
        totalPrice: 10000,
        subTotal: 10000,
        discountAmount: 0,
        taxRate: 0,
        taxAmount: 0,
        depositPercentage: 0,
        depositAmount: 0,
        amountPaid: 0,
        refundAmount: 0,
        status: BookingStatus.CONFIRMED,
        tenantId: tenant1,
      });

      // Use service to fetch with relations
      const result = await service.findOne(booking.id);

      expect(result).toBeDefined();
      expect(result.client).toBeDefined();
      expect(result.client.name).toBe('Test Client');
      expect(result.servicePackage).toBeDefined();
      expect(result.servicePackage.name).toBe('Premium Package');
    });
  });

  describe('lifecycle contract', () => {
    it('rejects status transition through generic update', async () => {
      const client = await clientRepository.save({
        name: 'Lifecycle Contract Client',
        email: 'lifecycle-contract@test.com',
        phone: '+1234567890',
        tenantId: tenant1,
      });

      const pkg = await packageRepository.save({
        name: 'Lifecycle Contract Package',
        description: 'Contract package',
        price: 1500,
        tenantId: tenant1,
      });

      const booking = await service.create({
        clientId: client.id,
        packageId: pkg.id,
        eventDate: getFutureDate(20),
        notes: 'Contract test',
      });

      await expect(service.update(booking.id, { status: BookingStatus.CONFIRMED }, {} as never)).rejects.toThrow(
        'booking.lifecycle_status_requires_workflow',
      );
    });
  });
});
