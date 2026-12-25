import { BadRequestException, ConflictException, Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { DataSource, SelectQueryBuilder } from 'typeorm';
import { CursorPaginationDto } from '../../../common/dto/cursor-pagination.dto';
import { createPaginatedResponse, PaginatedResponseDto } from '../../../common/dto/paginated-response.dto';
import { CombinedPaginationDto } from '../../../common/dto/combined-pagination.dto';
import { TenantContextService } from '../../../common/services/tenant-context.service';
import { CursorPaginationHelper } from '../../../common/utils/cursor-pagination.helper';
import { applyIlikeSearch } from '../../../common/utils/ilike-escape.util';
import { isPostgresUniqueViolation } from '../../../common/utils/error.util';
import { TenantScopedManager } from '../../../common/utils/tenant-scoped-manager';
import { AuditPublisher } from '../../audit/application/audit.publisher';
import { BookingStatus } from '../../bookings/domain/enums/booking-status.enum';
import { getTenantTimeZone } from '../../bookings/domain/utils/booking-schedule.helper';
import { computeBookingWindow } from '../../bookings/domain/utils/booking-window.util';
import { WALLET_PORT, type WalletPort } from '../../finance/application/ports/wallet.port';
import { TaskStatus } from '../../tasks/domain/enums/task-status.enum';
import { Role } from '../../users/domain/enums/role.enum';
import { UsersService } from '../../users/application/users.service';
import {
  AvailabilityQueryDto,
  AvailabilityWindowDto,
  CreateProfileDto,
  CreateStaffDto,
  CreateStaffResponseDto,
  ProfileFilterDto,
  UpdateProfileDto,
} from '../api/dto';
import { Profile } from '../domain/entities';
import { ProfileRepository } from '../infrastructure/profile.repository';

@Injectable()
export class HrService {
  private readonly logger = new Logger(HrService.name);
  private readonly tenantTx: TenantScopedManager;

  constructor(
    private readonly profileRepository: ProfileRepository,
    @Inject(WALLET_PORT) private readonly walletService: WalletPort,
    private readonly auditService: AuditPublisher,
    private readonly dataSource: DataSource,
    private readonly usersService: UsersService,
  ) {
    this.tenantTx = new TenantScopedManager(dataSource);
  }

  async createStaff(dto: CreateStaffDto): Promise<CreateStaffResponseDto> {
    const tenantId = TenantContextService.getTenantIdOrThrow();

    const allowedRoles = new Set<Role>([Role.OPS_MANAGER, Role.FIELD_STAFF, Role.CLIENT]);
    const requestedRole = dto.user.role ?? Role.FIELD_STAFF;

    if (!allowedRoles.has(requestedRole)) {
      throw new BadRequestException('hr.unsupported_studio_role');
    }

    try {
      return await this.tenantTx.run(async (manager) => {
        const createdUser = await this.usersService.createWithManager(manager, {
          email: dto.user.email,
          password: dto.user.password,
          role: requestedRole,
          tenantId,
        });

        await this.walletService.getOrCreateWalletWithManager(manager, createdUser.id);

        const profile = this.profileRepository.create({
          ...dto.profile,
          userId: createdUser.id,
          hireDate: dto.profile.hireDate ? new Date(dto.profile.hireDate) : null,
        });

        const savedProfile = await manager.save(profile);

        await this.auditService.log({
          action: 'CREATE',
          entityName: 'User',
          entityId: createdUser.id,
          newValues: {
            email: createdUser.email,
            role: createdUser.role,
            flow: 'create_staff',
          },
        });

        await this.auditService.log({
          action: 'CREATE',
          entityName: 'Profile',
          entityId: savedProfile.id,
          newValues: {
            userId: createdUser.id,
            firstName: savedProfile.firstName,
            lastName: savedProfile.lastName,
            baseSalary: savedProfile.baseSalary,
            flow: 'create_staff',
          },
        });

        return {
          userId: createdUser.id,
          profileId: savedProfile.id,
        };
      });
    } catch (error) {
      if (isPostgresUniqueViolation(error)) {
        throw new ConflictException('hr.user_or_profile_exists');
      }

      throw error;
    }
  }

  async getAvailabilityWindows(query: AvailabilityQueryDto): Promise<AvailabilityWindowDto[]> {
    const tenantId = TenantContextService.getTenantIdOrThrow();
    const { filterByUser, params, bookingStatusIdx, taskStatusIdx } = this.buildAvailabilityQueryParams(
      tenantId,
      query,
    );

    type AvailabilityRawRow = {
      user_id: string;
      booking_id: string;
      package_id: string;
      event_date: Date | string;
      start_time: string;
      duration_minutes: number | string;
    };

    const rawRows: AvailabilityRawRow[] = await this.dataSource.query(
      `
      SELECT DISTINCT rows.user_id, rows.booking_id, rows.package_id, rows.event_date, rows.start_time, rows.duration_minutes
      FROM (
        SELECT
          ta.user_id,
          booking.id AS booking_id,
          booking.package_id,
          booking.event_date,
          booking.start_time,
          booking.duration_minutes
        FROM task_assignees ta
        INNER JOIN tasks task
          ON task.id = ta.task_id
          AND task.tenant_id = $1
          AND task.deleted_at IS NULL
        INNER JOIN bookings booking
          ON booking.id = task.booking_id
          AND booking.tenant_id = $1
          AND booking.deleted_at IS NULL
        WHERE ta.tenant_id = $1
          AND booking.event_date >= $2
          AND booking.event_date <= $3
          AND booking.status != $${bookingStatusIdx}
          AND task.status != $${taskStatusIdx}
          AND booking.start_time IS NOT NULL
          AND booking.duration_minutes > 0

        UNION ALL

        SELECT
          task.assigned_user_id AS user_id,
          booking.id AS booking_id,
          booking.package_id,
          booking.event_date,
          booking.start_time,
          booking.duration_minutes
        FROM tasks task
        INNER JOIN bookings booking
          ON booking.id = task.booking_id
          AND booking.tenant_id = $1
          AND booking.deleted_at IS NULL
        WHERE task.tenant_id = $1
          AND task.deleted_at IS NULL
          AND task.assigned_user_id IS NOT NULL
          AND booking.event_date >= $2
          AND booking.event_date <= $3
          AND booking.status != $${bookingStatusIdx}
          AND task.status != $${taskStatusIdx}
          AND booking.start_time IS NOT NULL
          AND booking.duration_minutes > 0
      ) rows
      WHERE 1 = 1
      ${filterByUser}
      ORDER BY rows.user_id ASC, rows.booking_id ASC
      `,
      params,
    );

    const timeZone = await getTenantTimeZone(this.dataSource.manager, tenantId);
    const windowsByAssignment = new Map<string, AvailabilityWindowDto>();

    for (const row of rawRows) {
      const key = `${row.user_id}:${row.booking_id}`;
      if (windowsByAssignment.has(key)) {
        continue;
      }

      const window = computeBookingWindow(
        new Date(row.event_date),
        row.start_time,
        Number(row.duration_minutes),
        timeZone,
      );
      windowsByAssignment.set(key, {
        userId: row.user_id,
        bookingId: row.booking_id,
        packageId: row.package_id,
        start: window.start,
        end: window.end,
      });
    }

    return Array.from(windowsByAssignment.values());
  }

  // Profile Methods
  async createProfile(dto: CreateProfileDto): Promise<Profile> {
    const tenantId = TenantContextService.getTenantIdOrThrow();

    try {
      return await this.tenantTx.run(async (manager) => {
        // Step 1: Validate user belongs to the same tenant
        const user = await this.usersService.findOne(dto.userId);
        if (!user) {
          throw new NotFoundException('common.user_not_found');
        }
        if (user.tenantId !== tenantId) {
          throw new BadRequestException('hr.user_not_found_in_tenant');
        }

        // Step 2: Create wallet for the user within the profile transaction
        await this.walletService.getOrCreateWalletWithManager(manager, dto.userId);

        // Step 3: Create profile
        const profile = this.profileRepository.create({
          ...dto,
          hireDate: dto.hireDate ? new Date(dto.hireDate) : null,
        });
        const savedProfile = await manager.save(profile);

        // Step 4: Audit Log
        await this.auditService.log({
          action: 'CREATE',
          entityName: 'Profile',
          entityId: savedProfile.id,
          newValues: {
            userId: dto.userId,
            firstName: dto.firstName,
            lastName: dto.lastName,
            baseSalary: dto.baseSalary,
          },
        });

        return savedProfile;
      });
    } catch (e) {
      if (isPostgresUniqueViolation(e)) {
        this.logger.warn(`Profile already exists for user ${dto.userId}`);
        throw new ConflictException({
          code: 'hr.profile_exists_for_user',
          args: { userId: dto.userId },
        });
      }
      this.logger.error('Failed to create profile', e);
      throw e;
    } finally {
      // No cleanup needed with TenantScopedManager
    }
  }

  async findAllProfiles(query: CombinedPaginationDto = new CombinedPaginationDto()): Promise<Profile[]> {
    const profiles = await this.profileRepository.find({
      skip: query.getSkip(),
      take: query.getTake(),
    });

    await this.populateProfilesWithUsers(profiles);

    return profiles;
  }

  async findAllProfilesWithFilters(filter: ProfileFilterDto): Promise<PaginatedResponseDto<Profile>> {
    const qb = this.profileRepository.createQueryBuilder('profile');

    // Apply filters
    this.applyProfileFilters(qb, filter);

    // Get total count
    const total = await qb.getCount();

    // Apply pagination
    qb.skip(filter.getSkip()).take(filter.getTake());

    // Order by
    qb.orderBy('profile.hireDate', 'DESC').addOrderBy('profile.lastName', 'ASC');

    const profiles = await qb.getMany();

    // Populate user data
    await this.populateProfilesWithUsers(profiles);

    return createPaginatedResponse(profiles, total, filter.page || 1, filter.getTake());
  }

  async findAllProfilesWithFiltersCursor(
    filter: ProfileFilterDto,
  ): Promise<{ data: Profile[]; nextCursor: string | null }> {
    const qb = this.profileRepository.createQueryBuilder('profile');

    // Apply cursor pagination with filters
    const result = await CursorPaginationHelper.paginate(qb, {
      cursor: filter.cursor,
      limit: filter.limit,
      alias: 'profile',
      filters: (qb) => this.applyProfileFilters(qb, filter),
    });

    // Populate user data
    await this.populateProfilesWithUsers(result.data);

    return result;
  }

  private applyProfileFilters(qb: SelectQueryBuilder<Profile>, filter: ProfileFilterDto): void {
    if (filter.department) {
      qb.andWhere('profile.department = :department', { department: filter.department });
    }

    if (filter.contractType) {
      qb.andWhere('profile.contractType = :contractType', { contractType: filter.contractType });
    }

    if (filter.search) {
      applyIlikeSearch(
        qb,
        ["CONCAT_WS(' ', profile.firstName, profile.lastName)", 'profile.jobTitle', 'profile.phone'],
        filter.search,
        {
          phoneColumns: ['profile.phone'],
          related: [
            (match) =>
              `EXISTS (SELECT 1 FROM users su
                WHERE su.id = profile.userId AND su.tenant_id = profile.tenantId AND ${match(['su.email'])})`,
          ],
        },
      );
    }
  }

  async findAllProfilesCursor(query: CursorPaginationDto): Promise<{ data: Profile[]; nextCursor: string | null }> {
    const limit = query.limit || 20;

    const qb = this.profileRepository.createQueryBuilder('profile');

    // Helper adds orderBy and cursor filter
    const { data: profiles, nextCursor } = await CursorPaginationHelper.paginate(qb, {
      cursor: query.cursor,
      limit,
      alias: 'profile',
    });

    await this.populateProfilesWithUsers(profiles);

    return { data: profiles, nextCursor };
  }

  async findProfileById(id: string): Promise<Profile> {
    const profile = await this.profileRepository.findOne({
      where: { id },
    });
    if (!profile) {
      throw new NotFoundException('hr.profile_not_found');
    }
    const user = await this.usersService.findOne(profile.userId);
    profile.user = user;
    return profile;
  }

  async findProfileByUserId(userId: string): Promise<Profile | null> {
    const profile = await this.profileRepository.findOne({
      where: { userId },
    });

    if (profile) {
      const user = await this.usersService.findOne(userId);
      profile.user = user;
    }

    return profile;
  }

  async softDeleteProfileByUserId(userId: string, deletedBy?: string): Promise<void> {
    // Use findOne without throwing if not found, as this might be called asynchronously
    const profile = await this.profileRepository.findOne({
      where: { userId },
    });

    if (profile) {
      profile.deletedBy = deletedBy ?? null;
      await this.profileRepository.softRemove(profile);
      await this.auditService.log({
        action: 'DELETE',
        entityName: 'Profile',
        entityId: profile.id,
        notes: `Profile deleted via UserDeletedEvent for userId ${userId}`,
      });
    }
  }

  async updateProfile(id: string, dto: UpdateProfileDto): Promise<Profile> {
    const profile = await this.findProfileById(id);
    const oldValues = {
      firstName: profile.firstName,
      lastName: profile.lastName,
      baseSalary: profile.baseSalary,
      jobTitle: profile.jobTitle,
      hireDate: profile.hireDate,
      // Masked by the audit log; kept here so that a change of account leaves a trace.
      bankAccount: profile.bankAccount,
      phone: profile.phone,
      emergencyContactName: profile.emergencyContactName,
      emergencyContactPhone: profile.emergencyContactPhone,
      address: profile.address,
      city: profile.city,
      country: profile.country,
      department: profile.department,
      team: profile.team,
      contractType: profile.contractType,
    };

    this.applyProfileUpdates(profile, dto);
    const savedProfile = await this.profileRepository.save(profile);

    if (Object.values(dto).some((value) => value !== undefined)) {
      await this.auditService.log({
        action: 'UPDATE',
        entityName: 'Profile',
        entityId: id,
        oldValues,
        newValues: dto,
      });
    }

    return savedProfile;
  }

  async deleteProfile(id: string, deletedBy?: string): Promise<void> {
    const profile = await this.findProfileById(id);
    profile.deletedBy = deletedBy ?? null;
    await this.profileRepository.softRemove(profile);

    await this.auditService.log({
      action: 'DELETE',
      entityName: 'Profile',
      entityId: id,
      oldValues: {
        userId: profile.userId,
        firstName: profile.firstName,
        lastName: profile.lastName,
      },
      newValues: { deletedBy: deletedBy ?? null },
    });
  }

  async restoreProfile(id: string): Promise<Profile> {
    const profile = await this.profileRepository.findOneWithDeleted({ where: { id } });
    if (!profile?.deletedAt) {
      throw new NotFoundException('hr.profile_not_found');
    }

    if (await this.profileRepository.findOne({ where: { userId: profile.userId } })) {
      throw new ConflictException('hr.profile_restore_conflict');
    }

    try {
      await this.profileRepository.restore({ id });
    } catch (error) {
      // A profile created since the check: only one active profile per user is allowed.
      if (isPostgresUniqueViolation(error)) {
        throw new ConflictException('hr.profile_restore_conflict');
      }
      throw error;
    }
    profile.deletedAt = null;
    profile.deletedBy = null;
    await this.profileRepository.save(profile);

    await this.auditService.log({
      action: 'RESTORE',
      entityName: 'Profile',
      entityId: id,
      newValues: { restored: true },
    });

    return this.findProfileById(id);
  }

  async findDeletedProfiles(limit = 50): Promise<Profile[]> {
    const profiles = await this.profileRepository
      .createQueryBuilder('profile')
      .withDeleted()
      .andWhere('profile.deletedAt IS NOT NULL')
      .orderBy('profile.deletedAt', 'DESC')
      .take(limit)
      .getMany();
    await this.populateProfilesWithUsers(profiles);
    return profiles;
  }

  private async populateProfilesWithUsers(profiles: Profile[]): Promise<void> {
    if (!profiles.length) return;
    const userIds = profiles.map((p) => p.userId);
    const users = await this.usersService.findMany(userIds);

    profiles.forEach((profile) => {
      const user = users.find((u) => u.id === profile.userId);
      if (!user) {
        // Data-integrity edge case: the profile's owning user is missing (e.g. a race with
        // UserDeletedHandler). Log so it's visible to ops, but don't fail the whole list —
        // callers must treat `profile.user` as possibly undefined.
        this.logger.warn(`Profile ${profile.id} references missing user ${profile.userId}`);
      }
      profile.user = user;
    });
  }

  private applyProfileUpdates(profile: Profile, dto: UpdateProfileDto): void {
    if (dto.firstName !== undefined) profile.firstName = dto.firstName;
    if (dto.lastName !== undefined) profile.lastName = dto.lastName;
    if (dto.jobTitle !== undefined) profile.jobTitle = dto.jobTitle;
    if (dto.baseSalary !== undefined) profile.baseSalary = dto.baseSalary;
    if (dto.hireDate !== undefined) profile.hireDate = new Date(dto.hireDate);
    if (dto.bankAccount !== undefined) profile.bankAccount = dto.bankAccount;
    if (dto.phone !== undefined) profile.phone = dto.phone;
    if (dto.emergencyContactName !== undefined) profile.emergencyContactName = dto.emergencyContactName;
    if (dto.emergencyContactPhone !== undefined) profile.emergencyContactPhone = dto.emergencyContactPhone;
    if (dto.address !== undefined) profile.address = dto.address;
    if (dto.city !== undefined) profile.city = dto.city;
    if (dto.country !== undefined) profile.country = dto.country;
    if (dto.department !== undefined) profile.department = dto.department;
    if (dto.team !== undefined) profile.team = dto.team;
    if (dto.contractType !== undefined) profile.contractType = dto.contractType;
  }

  private buildAvailabilityQueryParams(
    tenantId: string,
    query: AvailabilityQueryDto,
  ): {
    filterByUser: string;
    params: unknown[];
    bookingStatusIdx: string;
    taskStatusIdx: string;
  } {
    if (query.userId) {
      return {
        filterByUser: 'AND rows.user_id = $4',
        params: [tenantId, query.start, query.end, query.userId, BookingStatus.CANCELLED, TaskStatus.CANCELLED],
        bookingStatusIdx: '5',
        taskStatusIdx: '6',
      };
    }
    return {
      filterByUser: '',
      params: [tenantId, query.start, query.end, BookingStatus.CANCELLED, TaskStatus.CANCELLED],
      bookingStatusIdx: '4',
      taskStatusIdx: '5',
    };
  }
}
