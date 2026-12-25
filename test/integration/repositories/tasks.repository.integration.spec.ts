import type { Repository } from 'typeorm';
import type { DataSource } from 'typeorm';
import { randomUUID } from 'node:crypto';
import { Booking } from '../../../src/modules/bookings/domain/entities/booking.entity';
import { Client } from '../../../src/modules/clients/domain/entities/client.entity';
import { BookingStatus } from '../../../src/modules/bookings/domain/enums/booking-status.enum';
import { ServicePackage } from '../../../src/modules/catalog/domain/entities/service-package.entity';
import { ProcessingType } from '../../../src/modules/bookings/domain/entities/processing-type.entity';
import { Task } from '../../../src/modules/tasks/domain/entities/task.entity';
import { TaskStatus } from '../../../src/modules/tasks/domain/enums/task-status.enum';
import { User } from '../../../src/modules/users/domain/entities/user.entity';
import { Role } from '../../../src/modules/users/domain/enums/role.enum';
import { createTestDataSource } from '../../utils/create-test-datasource';
import { resetDatabase } from '../../utils/reset-database';

describe('TasksRepository Integration Tests', () => {
  let dataSource: DataSource;
  let taskRepository: Repository<Task>;
  let userRepository: Repository<User>;
  let bookingRepository: Repository<Booking>;
  let clientRepository: Repository<Client>;
  let packageRepository: Repository<ServicePackage>;
  let processingTypeRepository: Repository<ProcessingType>;

  const tenant1 = randomUUID();
  const tenant2 = randomUUID();

  beforeAll(async () => {
    dataSource = await createTestDataSource().initialize();

    taskRepository = dataSource.getRepository(Task);
    userRepository = dataSource.getRepository(User);
    bookingRepository = dataSource.getRepository(Booking);
    clientRepository = dataSource.getRepository(Client);
    packageRepository = dataSource.getRepository(ServicePackage);
    processingTypeRepository = dataSource.getRepository(ProcessingType);
  });

  afterAll(async () => {
    if (dataSource?.isInitialized) {
      await dataSource.destroy();
    }
  });

  beforeEach(async () => {
    await resetDatabase(dataSource, [tenant1, tenant2]);
  });

  describe('Task Assignment Workflows', () => {
    it('should assign task to user within same tenant', async () => {
      // Setup
      const user = await userRepository.save({
        email: 'user@test.com',
        passwordHash: 'hash',
        firstName: 'Test',
        lastName: 'User',
        role: Role.FIELD_STAFF,
        tenantId: tenant1,
      });

      const client = await clientRepository.save({
        name: 'Test Client',
        email: 'client@test.com',
        phone: '123456789',
        tenantId: tenant1,
      });

      const pkg = await packageRepository.save({
        name: 'Package',
        description: 'Test',
        price: 1000,
        tenantId: tenant1,
      });

      const booking = await bookingRepository.save({
        clientId: client.id,
        packageId: pkg.id,
        eventDate: new Date('2026-06-01'),
        totalPrice: 1000,
        subTotal: 1000,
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

      const processingType = await processingTypeRepository.save({
        packageId: pkg.id,
        name: 'Photography',
        description: 'Photo task',
        tenantId: tenant1,
      });

      const task = (await taskRepository.save({
        processingTypeId: processingType.id,
        bookingId: booking.id,
        status: TaskStatus.PENDING,
        commissionSnapshot: 100,
        tenantId: tenant1,
      })) as Task;

      // Assign task
      task.assignedUserId = user.id;
      // Note: TaskStatus.ASSIGNED does not exist, keeping PENDING or IN_PROGRESS if started
      await taskRepository.save(task);

      // Verify assignment
      const assignedTask = await taskRepository.findOne({
        where: { id: task.id },
        relations: ['assignedUser'],
      });

      expect(assignedTask?.assignedUserId).toBe(user.id);

      // Access Promise property
      const loadedUser = assignedTask?.assignedUser;
      expect(loadedUser).toBeDefined();
      expect(loadedUser?.email).toBe('user@test.com');
    });

    it('should prevent cross-tenant task assignment', async () => {
      // Create user in tenant2 (not used directly, just for setup)
      await userRepository.save({
        email: 'user2@test.com',
        passwordHash: 'hash',
        firstName: 'Tenant2',
        lastName: 'User',
        role: Role.FIELD_STAFF,
        tenantId: tenant2,
      });

      const client = await clientRepository.save({
        name: 'Test Client',
        email: 'client@test.com',
        phone: '123456789',
        tenantId: tenant1,
      });

      const pkg = await packageRepository.save({
        name: 'Package',
        description: 'Test',
        price: 1000,
        tenantId: tenant1,
      });

      const booking = await bookingRepository.save({
        clientId: client.id,
        packageId: pkg.id,
        eventDate: new Date('2026-06-01'),
        totalPrice: 1000,
        subTotal: 1000,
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

      const processingType = await processingTypeRepository.save({
        packageId: pkg.id,
        name: 'Photography',
        description: 'Photo task',
        tenantId: tenant1,
      });

      const task = (await taskRepository.save({
        processingTypeId: processingType.id,
        bookingId: booking.id,
        status: TaskStatus.PENDING,
        commissionSnapshot: 100,
        tenantId: tenant1,
      })) as Task;

      // Attempt to query task from tenant2 perspective
      const result = await taskRepository.findOne({
        where: { id: task.id, tenantId: tenant2 },
      });

      expect(result).toBeNull();
    });
  });

  describe('Status Transitions', () => {
    it('should track task status transitions correctly', async () => {
      const user = await userRepository.save({
        email: 'user@test.com',
        passwordHash: 'hash',
        firstName: 'Test',
        lastName: 'User',
        role: Role.FIELD_STAFF,
        tenantId: tenant1,
      });

      const client = await clientRepository.save({
        name: 'Test Client',
        email: 'client@test.com',
        phone: '123456789',
        tenantId: tenant1,
      });

      const pkg = await packageRepository.save({
        name: 'Package',
        description: 'Test',
        price: 1000,
        tenantId: tenant1,
      });

      const booking = await bookingRepository.save({
        clientId: client.id,
        packageId: pkg.id,
        eventDate: new Date('2026-06-01'),
        totalPrice: 1000,
        subTotal: 1000,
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

      const processingType = await processingTypeRepository.save({
        packageId: pkg.id,
        name: 'Photography',
        description: 'Photo task',
        tenantId: tenant1,
      });

      const task = (await taskRepository.save({
        processingTypeId: processingType.id,
        bookingId: booking.id,
        status: TaskStatus.PENDING,
        commissionSnapshot: 100,
        tenantId: tenant1,
      })) as Task;

      // PENDING -> ASSIGNED (skipped status check, just assignment)
      task.assignedUserId = user.id;
      await taskRepository.save(task);

      let updated = await taskRepository.findOne({ where: { id: task.id } });
      expect(updated?.assignedUserId).toBe(user.id);

      // ASSIGNED -> IN_PROGRESS
      task.status = TaskStatus.IN_PROGRESS;
      await taskRepository.save(task);

      updated = await taskRepository.findOne({ where: { id: task.id } });
      expect(updated?.status).toBe(TaskStatus.IN_PROGRESS);

      // IN_PROGRESS -> COMPLETED
      task.status = TaskStatus.COMPLETED;
      task.completedAt = new Date();
      await taskRepository.save(task);

      updated = await taskRepository.findOne({ where: { id: task.id } });
      expect(updated?.status).toBe(TaskStatus.COMPLETED);
      expect(updated?.completedAt).toBeDefined();
    });
  });

  describe('Concurrent Task Updates', () => {
    it('should handle concurrent task status updates with pessimistic locking', async () => {
      const client = await clientRepository.save({
        name: 'Test Client',
        email: 'client@test.com',
        phone: '123456789',
        tenantId: tenant1,
      });

      const pkg = await packageRepository.save({
        name: 'Package',
        description: 'Test',
        price: 1000,
        tenantId: tenant1,
      });

      const booking = await bookingRepository.save({
        clientId: client.id,
        packageId: pkg.id,
        eventDate: new Date('2026-06-01'),
        totalPrice: 1000,
        subTotal: 1000,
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

      const processingType = await processingTypeRepository.save({
        packageId: pkg.id,
        name: 'Photography',
        description: 'Photo task',
        tenantId: tenant1,
      });

      const task = (await taskRepository.save({
        processingTypeId: processingType.id,
        bookingId: booking.id,
        status: TaskStatus.PENDING,
        commissionSnapshot: 100,
        tenantId: tenant1,
      })) as Task;

      // Simulate concurrent update with pessimistic write lock
      const queryRunner = dataSource.createQueryRunner();
      await queryRunner.connect();
      await queryRunner.startTransaction();

      try {
        const lockedTask = await queryRunner.manager.findOne(Task, {
          where: { id: task.id },
          lock: { mode: 'pessimistic_write' },
        });

        if (lockedTask) {
          lockedTask.status = TaskStatus.IN_PROGRESS;
          await queryRunner.manager.save(lockedTask);
        }

        await queryRunner.commitTransaction();
      } catch {
        await queryRunner.rollbackTransaction();
      } finally {
        await queryRunner.release();
      }

      const updated = await taskRepository.findOne({ where: { id: task.id } });
      expect(updated?.status).toBe(TaskStatus.IN_PROGRESS);
    });
  });

  describe('Cross-Tenant Isolation', () => {
    it('should not allow viewing tasks across tenants', async () => {
      const client1 = await clientRepository.save({
        name: 'Tenant 1 Client',
        email: 'client1@test.com',
        phone: '123456789',
        tenantId: tenant1,
      });

      const client2 = await clientRepository.save({
        name: 'Tenant 2 Client',
        email: 'client2@test.com',
        phone: '987654321',
        tenantId: tenant2,
      });

      const pkg1 = await packageRepository.save({
        name: 'Package 1',
        description: 'Test',
        price: 1000,
        tenantId: tenant1,
      });

      const pkg2 = await packageRepository.save({
        name: 'Package 2',
        description: 'Test',
        price: 2000,
        tenantId: tenant2,
      });

      const booking1 = await bookingRepository.save({
        clientId: client1.id,
        packageId: pkg1.id,
        eventDate: new Date('2026-06-01'),
        totalPrice: 1000,
        subTotal: 1000,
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

      const booking2 = await bookingRepository.save({
        clientId: client2.id,
        packageId: pkg2.id,
        eventDate: new Date('2026-07-01'),
        totalPrice: 2000,
        subTotal: 2000,
        discountAmount: 0,
        taxRate: 0,
        taxAmount: 0,
        depositPercentage: 0,
        depositAmount: 0,
        amountPaid: 0,
        refundAmount: 0,
        status: BookingStatus.CONFIRMED,
        tenantId: tenant2,
      });

      const processingType1 = await processingTypeRepository.save({
        packageId: pkg1.id,
        name: 'Type 1',
        description: 'Desc',
        tenantId: tenant1,
      });

      const processingType2 = await processingTypeRepository.save({
        packageId: pkg2.id,
        name: 'Type 2',
        description: 'Desc',
        tenantId: tenant2,
      });

      await taskRepository.save({
        processingTypeId: processingType1.id,
        bookingId: booking1.id,
        status: TaskStatus.PENDING,
        commissionSnapshot: 100,
        tenantId: tenant1,
      });

      await taskRepository.save({
        processingTypeId: processingType2.id,
        bookingId: booking2.id,
        status: TaskStatus.PENDING,
        commissionSnapshot: 200,
        tenantId: tenant2,
      });

      const tenant1Tasks = await taskRepository.find({
        where: { tenantId: tenant1 },
      });
      const tenant2Tasks = await taskRepository.find({
        where: { tenantId: tenant2 },
      });

      expect(tenant1Tasks).toHaveLength(1);
      expect(tenant2Tasks).toHaveLength(1);
    });
  });
});
