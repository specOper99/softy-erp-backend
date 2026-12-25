import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Counter } from 'prom-client';
import { DataSource, EntityManager, In, IsNull, SelectQueryBuilder } from 'typeorm';
import { BUSINESS_CONSTANTS } from '../../../common/constants/business.constants';
import { OutboxEvent } from '../../../common/entities/outbox-event.entity';
import { BookingsPricingService } from './bookings-pricing.service';

import { FlagsService } from '../../../common/flags/flags.service';
import { MetricsFactory } from '../../../common/services/metrics.factory';
import { TenantContextService } from '../../../common/services/tenant-context.service';
import { CursorPaginationHelper } from '../../../common/utils/cursor-pagination.helper';
import { CatalogService } from '../../catalog/application/catalog.service';
import { Transaction } from '../../finance/domain/entities/transaction.entity';
import { PaymentStatus } from '../../finance/domain/enums/payment-status.enum';
import { Task } from '../../tasks/domain/entities/task.entity';
import { User } from '../../users/domain/entities/user.entity';
import { Role } from '../../users/domain/enums/role.enum';
import {
  BookingAvailabilityConflictCode,
  BookingAvailabilityQueryDto,
  BookingAvailabilityResponseDto,
  BookingCursorFilterDto,
  BookingFilterDto,
  BookingSortBy,
  CreateBookingDto,
  SortOrder,
  UpdateBookingDto,
} from '../api/dto';
import { Booking } from '../domain/entities/booking.entity';
import { ProcessingType } from '../domain/entities/processing-type.entity';

import { BookingStatus } from '../domain/enums/booking-status.enum';

import { AvailabilityCacheOwnerService } from '../../../common/cache/availability-cache-owner.service';
import { toErrorMessage } from '../../../common/utils/error.util';
import { MathUtils } from '../../../common/utils/math.utils';
import { AuditService } from '../../audit/application/audit.service';
import { BookingRepository } from '../infrastructure/booking.repository';
import { ProcessingTypeRepository } from '../infrastructure/processing-type.repository';
import {
  applyBookingFilters,
  type BookingFilterParams,
  hasDateOnlyRange,
} from '../domain/utils/booking-query-builder.util';
import {
  assertAssignedStaffFree,
  getTenantTimeZone,
  lockBookingSchedule,
  parseBookingDate,
} from '../domain/utils/booking-schedule.helper';
import { StaffConflictService } from './staff-conflict.service';

@Injectable()
export class BookingsService {
  private readonly logger = new Logger(BookingsService.name);
  private readonly lifecycleStatusRejectedCounter: Counter<'tenantId' | 'enforced'>;

  constructor(
    private readonly bookingRepository: BookingRepository,
    private readonly catalogService: CatalogService,
    private readonly dataSource: DataSource,
    private readonly availabilityCacheOwner: AvailabilityCacheOwnerService,
    private readonly staffConflictService: StaffConflictService,
    private readonly flagsService: FlagsService,
    metricsFactory: MetricsFactory,
    private readonly processingTypeRepository: ProcessingTypeRepository,
    private readonly auditService: AuditService,
    private readonly pricingService: BookingsPricingService,
  ) {
    this.lifecycleStatusRejectedCounter = metricsFactory.getOrCreateCounter({
      name: 'booking_lifecycle_status_update_rejected_total',
      help: 'Total generic booking update status transition attempts rejected',
      labelNames: ['tenantId', 'enforced'],
    });
  }

  private async invalidateAvailability(booking: Booking): Promise<void> {
    if (!booking.eventDate || !booking.packageId) return;
    try {
      const dateStr = booking.eventDate.toISOString().split('T')[0] ?? '';
      await this.availabilityCacheOwner.delAvailability(booking.tenantId, booking.packageId, dateStr);
    } catch (err) {
      const message = toErrorMessage(err);
      this.logger.warn(`Failed to invalidate availability cache: ${message}`);
    }
  }

  private validateProcessingTypeSelection(
    requestedIds: string[],
    processingTypes: ProcessingType[],
    packageId: string,
  ): ProcessingType[] {
    const uniqueIds = Array.from(new Set(requestedIds));
    const validTypes = processingTypes.filter((pt) => pt.packageId === packageId);
    const validIds = new Set(validTypes.map((pt) => pt.id));
    const allRequestedTypesMatchPackage = uniqueIds.every((id) => validIds.has(id));

    if (validTypes.length !== uniqueIds.length || !allRequestedTypesMatchPackage) {
      throw new BadRequestException('booking.processing_type_package_mismatch');
    }

    return validTypes;
  }

  private async findPackageProcessingTypes(
    ids: string[] | undefined,
    tenantId: string,
    packageId: string,
  ): Promise<ProcessingType[]> {
    const uniqueIds = Array.from(new Set(ids ?? []));
    if (uniqueIds.length === 0) return [];

    const processingTypes = await this.processingTypeRepository.find({
      where: { id: In(uniqueIds), tenantId },
    });

    return this.validateProcessingTypeSelection(uniqueIds, processingTypes, packageId);
  }

  private sumPrices(processingTypes: ProcessingType[]): number {
    return processingTypes.reduce((sum, pt) => MathUtils.add(sum, Number(pt.price) || 0), 0);
  }

  private assertEventDateInFuture(eventDate: Date): void {
    const oneHourFromNow = new Date(Date.now() + BUSINESS_CONSTANTS.BOOKING.MIN_LEAD_TIME_MS);
    if (eventDate < oneHourFromNow) {
      throw new BadRequestException('booking.event_date_must_be_future');
    }
  }

  private async getFilterTimeZone(filters: BookingFilterParams, tenantId: string): Promise<string | undefined> {
    return hasDateOnlyRange(filters) ? getTenantTimeZone(this.dataSource.manager, tenantId) : undefined;
  }

  async create(dto: CreateBookingDto): Promise<Booking> {
    const tenantId = TenantContextService.getTenantIdOrThrow();
    // Validate package exists and get price
    const pkg = await this.catalogService.findPackageById(dto.packageId);

    // Validate event date is at least 1 hour in the future
    const eventDate = await parseBookingDate(this.dataSource.manager, tenantId, dto.eventDate);
    this.assertEventDateInFuture(eventDate);

    const priceInput = {
      packagePrice: Number(pkg.price),
      taxRate: dto.taxRate ?? 0,
      depositPercentage: dto.depositPercentage ?? 0,
      discountAmount: dto.discountAmount ?? 0,
    };

    // Add selected processing type prices to the package base price
    const selectedProcessingTypes = await this.findPackageProcessingTypes(
      dto.processingTypeIds,
      tenantId,
      dto.packageId,
    );
    if ((dto.processingTypeIds?.length ?? 0) > 0) {
      priceInput.packagePrice = MathUtils.add(priceInput.packagePrice, this.sumPrices(selectedProcessingTypes));
    }

    this.pricingService.validate(priceInput.taxRate, priceInput.depositPercentage);
    const pricing = this.pricingService.calculate(priceInput);

    if (dto.startTime && pkg.durationMinutes > 0 && !dto.skipAvailabilityCheck) {
      await this.ensureNoStaffConflict({
        packageId: dto.packageId,
        eventDate,
        startTime: dto.startTime,
        durationMinutes: pkg.durationMinutes,
      });
    }

    const booking = this.bookingRepository.create({
      clientId: dto.clientId,
      eventDate,
      packageId: dto.packageId,
      notes: dto.notes,
      startTime: dto.startTime ?? null,
      durationMinutes: pkg.durationMinutes,
      subTotal: pricing.subTotal,
      discountAmount: pricing.discountAmount,
      taxRate: pricing.taxRate,
      taxAmount: pricing.taxAmount,
      totalPrice: pricing.totalPrice,
      status: BookingStatus.DRAFT,
      depositPercentage: pricing.depositPercentage,
      depositAmount: pricing.depositAmount,
      amountPaid: 0,
      refundAmount: 0,
      paymentStatus: PaymentStatus.UNPAID,
      locationLink: dto.locationLink ?? null,
    });

    const savedBooking = await this.dataSource.transaction(async (manager) => {
      let saved = await manager.save(Booking, booking);

      // Attach processing types via join table if provided
      if ((dto.processingTypeIds?.length ?? 0) > 0) {
        saved.processingTypes = selectedProcessingTypes;
        saved = await manager.save(Booking, saved);
      } else {
        saved.processingTypes = [];
      }

      // Enqueue domain event via transactional outbox for reliable cross-module delivery
      await manager.save(OutboxEvent, {
        aggregateId: saved.id,
        aggregateType: 'Booking',
        type: 'BookingCreatedEvent',
        tenantId,
        occurredAt: saved.createdAt,
        payload: {
          bookingId: saved.id,
          tenantId,
          clientId: saved.clientId,
          clientEmail: '',
          clientName: '',
          packageId: saved.packageId,
          packageName: pkg.name,
          totalPrice: saved.totalPrice,
          assignedUserId: null,
          eventDate: saved.eventDate,
          createdAt: saved.createdAt,
        },
      });

      return saved;
    });

    await this.auditService.log({
      action: 'CREATE',
      entityName: 'Booking',
      entityId: savedBooking.id,
      newValues: { eventDate: savedBooking.eventDate, totalPrice: Number(savedBooking.totalPrice) },
    });
    await this.invalidateAvailability(savedBooking);

    return savedBooking;
  }

  async findAll(query: BookingFilterDto = new BookingFilterDto(), user?: User): Promise<Booking[]> {
    const tenantId = TenantContextService.getTenantIdOrThrow();
    const qb = this.bookingRepository.createQueryBuilder('booking');

    // List path intentionally omits tasks join (cartesian risk). Detail via findOne.
    qb.leftJoinAndSelect('booking.client', 'client')
      .leftJoinAndSelect('booking.servicePackage', 'servicePackage')
      .leftJoinAndSelect('booking.processingTypes', 'processingTypes')
      .where('booking.tenantId = :tenantId', { tenantId });

    const sortOrder = query.sortOrder === SortOrder.Asc ? SortOrder.Asc : SortOrder.Desc;

    const SORT_COLUMNS: Record<BookingSortBy, string> = {
      [BookingSortBy.CreatedAt]: 'booking.createdAt',
      [BookingSortBy.EventDate]: 'booking.eventDate',
      [BookingSortBy.TotalPrice]: 'booking.totalPrice',
    };

    const sortBy: BookingSortBy =
      query.sortBy && Object.values(BookingSortBy).includes(query.sortBy) ? query.sortBy : BookingSortBy.CreatedAt;

    qb.orderBy(SORT_COLUMNS[sortBy], sortOrder);

    qb.skip(query.getSkip()).take(query.getTake());

    if (query.includeDeleted && user?.role === Role.ADMIN) {
      qb.withDeleted();
    }

    applyBookingFilters(qb, query, await this.getFilterTimeZone(query, tenantId));

    // RBAC: FIELD_STAFF can only see bookings they are assigned to via tasks
    if (user?.role === Role.FIELD_STAFF) {
      this.applyFieldStaffFilter(qb, user.id);
    }

    return qb.getMany();
  }

  async findAllCursor(
    query: BookingCursorFilterDto,
    user?: User,
  ): Promise<{ data: Booking[]; nextCursor: string | null }> {
    const tenantId = TenantContextService.getTenantIdOrThrow();

    const qb = this.bookingRepository.createQueryBuilder('booking');

    qb.leftJoinAndSelect('booking.client', 'client')
      .leftJoinAndSelect('booking.servicePackage', 'servicePackage')
      .leftJoinAndSelect('booking.processingTypes', 'processingTypes')
      .where('booking.tenantId = :tenantId', { tenantId });

    applyBookingFilters(qb, query, await this.getFilterTimeZone(query, tenantId));

    // RBAC: FIELD_STAFF can only see bookings they are assigned to via tasks
    if (user?.role === Role.FIELD_STAFF) {
      this.applyFieldStaffFilter(qb, user.id);
    }

    return CursorPaginationHelper.paginate(qb, {
      cursor: query.cursor,
      limit: query.limit,
      alias: 'booking',
    });
  }

  async findOne(id: string, user?: User): Promise<Booking> {
    const tenantId = TenantContextService.getTenantIdOrThrow();
    const qb = this.bookingRepository.createQueryBuilder('booking');
    qb.andWhere('booking.id = :id AND booking.tenantId = :tenantId', { id, tenantId });

    // Apply standard relations
    qb.leftJoinAndSelect('booking.client', 'client')
      .leftJoinAndSelect('booking.servicePackage', 'servicePackage')
      .leftJoinAndSelect('booking.processingTypes', 'processingTypes')
      .leftJoinAndSelect(Task, 'tasks', 'tasks.bookingId = booking.id AND tasks.tenantId = booking.tenantId')
      .leftJoinAndSelect('tasks.assignedUser', 'assignedUser')
      .leftJoinAndSelect('tasks.processingType', 'taskProcessingType');

    // RBAC: FIELD_STAFF can only see bookings they are assigned to via tasks
    if (user?.role === Role.FIELD_STAFF) {
      this.applyFieldStaffFilter(qb, user.id);
    }

    const booking = await qb.getOne();
    if (!booking) {
      throw new NotFoundException({
        code: 'bookings.not_found_by_id',
        args: { id },
      });
    }
    return booking;
  }

  private stripDirectLifecycleStatusUpdate(dto: UpdateBookingDto, tenantId: string, bookingId: string): void {
    if (dto.status === undefined) {
      return;
    }

    const enforceStrictLifecycle = this.flagsService.isEnabled(
      'strictBookingLifecycle',
      { tenantId, bookingId, requestedStatus: dto.status },
      true,
    );

    this.lifecycleStatusRejectedCounter.inc({ tenantId, enforced: enforceStrictLifecycle ? 'true' : 'false' });

    if (enforceStrictLifecycle) {
      throw new BadRequestException('booking.lifecycle_status_requires_workflow');
    }

    delete dto.status;
  }

  /**
   * Keeps only the fields whose value differs from the stored booking. The edit dialog always sends the whole form,
   * and an untouched field must not re-run its checks or reprice the booking.
   */
  private pickChanges(booking: Booking, dto: UpdateBookingDto, eventDate: Date | undefined): UpdateBookingDto {
    const changes: UpdateBookingDto = {};
    const { clientId, startTime, notes, packageId, locationLink, processingTypeIds } = dto;

    if (clientId !== undefined && clientId !== booking.clientId) changes.clientId = clientId;
    if (startTime !== undefined && startTime !== booking.startTime) changes.startTime = startTime;
    if (notes !== undefined && (notes ?? '') !== (booking.notes ?? '')) changes.notes = notes;
    if (packageId !== undefined && packageId !== booking.packageId) changes.packageId = packageId;
    if (locationLink !== undefined && (locationLink ?? '') !== (booking.locationLink ?? '')) {
      changes.locationLink = locationLink;
    }
    // Forms edit whole minutes, so stored seconds that were not sent back are not a change.
    if (eventDate && Math.floor(+eventDate / 60_000) !== Math.floor(+booking.eventDate / 60_000)) {
      changes.eventDate = dto.eventDate;
    }
    for (const field of ['taxRate', 'discountAmount', 'depositPercentage'] as const) {
      if (dto[field] != null && dto[field] !== Number(booking[field] ?? 0)) changes[field] = dto[field];
    }
    if (processingTypeIds) {
      const next = new Set(processingTypeIds);
      const current = booking.processingTypes ?? [];
      // Services belong to a package, so a new package needs them checked again even if the list is the same.
      if (changes.packageId || next.size !== current.length || current.some((pt) => !next.has(pt.id))) {
        changes.processingTypeIds = processingTypeIds;
      }
    }
    return changes;
  }

  private assertChangesAllowed(booking: Booking, changes: UpdateBookingDto): void {
    if (booking.status === BookingStatus.DRAFT) {
      return;
    }

    const disallowed = Object.keys(changes).filter((field) => field !== 'notes');
    if (disallowed.length === 1 && disallowed[0] === 'processingTypeIds') {
      throw new BadRequestException('booking.services_locked_after_confirm');
    }
    if (disallowed.length > 0) {
      throw new BadRequestException('booking.cannot_update_non_draft');
    }
  }

  private async assertDraftScheduleConflictFree(
    manager: EntityManager,
    booking: Booking,
    changes: UpdateBookingDto,
    eventDate: Date,
  ): Promise<void> {
    if (!changes.eventDate && !changes.startTime && !changes.packageId) {
      return;
    }

    const startTime = changes.startTime ?? booking.startTime;
    const packageId = changes.packageId ?? booking.packageId;
    const pkg = await this.catalogService.findPackageById(packageId);
    if (startTime && pkg.durationMinutes > 0) {
      await this.ensureNoStaffConflict({
        packageId,
        eventDate,
        startTime,
        durationMinutes: pkg.durationMinutes,
        manager,
      });
    }
  }

  private async applyDraftPriceRecalculation(
    booking: Booking,
    changes: UpdateBookingDto,
    nextProcessingTypes: ProcessingType[],
  ): Promise<void> {
    const itemsChanged = changes.packageId !== undefined || changes.processingTypeIds !== undefined;
    const ratesChanged =
      changes.taxRate !== undefined || changes.depositPercentage !== undefined || changes.discountAmount !== undefined;
    if (!itemsChanged && !ratesChanged) {
      return;
    }

    // Same package and services: keep the price that was quoted, even if the catalog has changed since.
    let itemsTotal = Number(booking.subTotal) || 0;
    if (itemsChanged) {
      const pkg = await this.catalogService.findPackageById(changes.packageId ?? booking.packageId);
      itemsTotal = MathUtils.add(Number(pkg.price) || 0, this.sumPrices(nextProcessingTypes));
      booking.packageId = pkg.id;
      booking.durationMinutes = pkg.durationMinutes;
    }

    const pricing = this.pricingService.calculate({
      packagePrice: itemsTotal,
      taxRate: changes.taxRate ?? Number(booking.taxRate),
      depositPercentage: changes.depositPercentage ?? Number(booking.depositPercentage),
      discountAmount: changes.discountAmount ?? Number(booking.discountAmount ?? 0),
    });

    booking.subTotal = pricing.subTotal;
    booking.discountAmount = pricing.discountAmount;
    booking.taxRate = pricing.taxRate;
    booking.taxAmount = pricing.taxAmount;
    booking.totalPrice = pricing.totalPrice;
    booking.depositPercentage = pricing.depositPercentage;
    booking.depositAmount = pricing.depositAmount;
    booking.paymentStatus = booking.derivePaymentStatus();
  }

  private async resolveNextProcessingTypes(
    manager: EntityManager,
    booking: Booking,
    changes: UpdateBookingDto,
  ): Promise<ProcessingType[]> {
    const ids = changes.processingTypeIds;
    if (ids === undefined) {
      return booking.processingTypes ?? [];
    }
    if (ids.length === 0) {
      return [];
    }

    const types = await manager.find(ProcessingType, {
      where: { id: In(Array.from(new Set(ids))), tenantId: booking.tenantId },
    });
    return this.validateProcessingTypeSelection(ids, types, changes.packageId ?? booking.packageId);
  }

  private async persistBookingUpdateOutbox(
    manager: EntityManager,
    saved: Booking,
    allowedChanges: Record<string, unknown>,
    originalPricing: { subTotal: number; taxAmount: number; totalPrice: number },
  ): Promise<void> {
    await manager.save(OutboxEvent, {
      aggregateId: saved.id,
      aggregateType: 'Booking',
      type: 'BookingUpdatedEvent',
      tenantId: saved.tenantId,
      payload: {
        bookingId: saved.id,
        tenantId: saved.tenantId,
        changes: allowedChanges,
        updatedAt: new Date(),
      },
    });

    const newSubTotal = Number(saved.subTotal || 0);
    const newTaxAmount = Number(saved.taxAmount || 0);
    const newTotalPrice = Number(saved.totalPrice || 0);

    if (
      originalPricing.subTotal !== newSubTotal ||
      originalPricing.taxAmount !== newTaxAmount ||
      originalPricing.totalPrice !== newTotalPrice
    ) {
      await manager.save(OutboxEvent, {
        aggregateId: saved.id,
        aggregateType: 'Booking',
        type: 'BookingPriceChangedEvent',
        tenantId: saved.tenantId,
        payload: {
          bookingId: saved.id,
          tenantId: saved.tenantId,
          oldSubTotal: originalPricing.subTotal,
          newSubTotal,
          oldTaxAmount: originalPricing.taxAmount,
          newTaxAmount,
          oldTotalPrice: originalPricing.totalPrice,
          newTotalPrice,
        },
      });
    }
  }

  async update(id: string, inputDto: UpdateBookingDto, user: User): Promise<Booking> {
    const dto = { ...inputDto };
    const tenantId = TenantContextService.getTenantIdOrThrow();

    this.stripDirectLifecycleStatusUpdate(dto, tenantId, id);

    const existingBooking = await this.findOne(id, user);

    const { savedBooking, changes, oldTotalPrice } = await this.dataSource.transaction(async (manager) => {
      const booking = await manager.findOne(Booking, {
        where: { id, tenantId: existingBooking.tenantId },
        lock: { mode: 'pessimistic_write' },
      });

      if (!booking) {
        throw new NotFoundException('bookings.not_found');
      }

      // Checked on the locked row, so a confirm or cancel that got there first is respected.
      booking.processingTypes = await this.loadProcessingTypes(manager, booking);
      const requestedDate = dto.eventDate ? await parseBookingDate(manager, tenantId, dto.eventDate) : undefined;
      const changes = this.pickChanges(booking, dto, requestedDate);
      this.assertChangesAllowed(booking, changes);
      if (Object.keys(changes).length === 0) {
        return { savedBooking: booking, changes, oldTotalPrice: Number(booking.totalPrice) };
      }

      const eventDate = changes.eventDate && requestedDate ? requestedDate : booking.eventDate;
      if (changes.eventDate) {
        this.assertEventDateInFuture(eventDate);
      }
      if (!dto.skipAvailabilityCheck) {
        await this.assertDraftScheduleConflictFree(manager, booking, changes, eventDate);
      }

      const originalPricing = {
        subTotal: Number(booking.subTotal || 0),
        taxAmount: Number(booking.taxAmount || 0),
        totalPrice: Number(booking.totalPrice || 0),
      };

      const nextProcessingTypes = await this.resolveNextProcessingTypes(manager, booking, changes);
      await this.applyDraftPriceRecalculation(booking, changes, nextProcessingTypes);

      booking.eventDate = eventDate;
      booking.processingTypes = nextProcessingTypes;
      if (changes.clientId !== undefined) booking.clientId = changes.clientId;
      if (changes.startTime !== undefined) booking.startTime = changes.startTime;
      if (changes.notes !== undefined) booking.notes = changes.notes;
      if (changes.locationLink !== undefined) booking.locationLink = changes.locationLink;

      const saved = await manager.save(booking);
      await this.persistBookingUpdateOutbox(manager, saved, { ...changes }, originalPricing);
      return { savedBooking: saved, changes, oldTotalPrice: originalPricing.totalPrice };
    });

    if (Object.keys(changes).length > 0) {
      await this.auditService.log({
        action: 'UPDATE',
        entityName: 'Booking',
        entityId: id,
        oldValues: { totalPrice: oldTotalPrice },
        // Field names only: notes and links can hold personal details.
        newValues: { totalPrice: Number(savedBooking.totalPrice), changedFields: Object.keys(changes) },
      });
    }

    if (changes.eventDate || changes.startTime) {
      await this.invalidateAvailability(savedBooking);
    }

    return savedBooking;
  }

  private async loadProcessingTypes(manager: EntityManager, booking: Booking): Promise<ProcessingType[]> {
    const withTypes = await manager.findOne(Booking, {
      where: { id: booking.id, tenantId: booking.tenantId },
      relations: ['processingTypes'],
    });
    return withTypes?.processingTypes ?? [];
  }

  /**
   * Deleting is only for drafts that never took money. Anything else is cancelled instead, which reverses the
   * income, the tasks and the commissions.
   */
  async remove(id: string, reason: string | undefined, user: User): Promise<void> {
    const { tenantId } = await this.findOne(id, user);

    const booking = await this.dataSource.transaction(async (manager) => {
      const lockedBooking = await manager.findOne(Booking, {
        where: { id, tenantId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!lockedBooking) {
        throw new NotFoundException('bookings.not_found');
      }

      if (lockedBooking.status === BookingStatus.COMPLETED || lockedBooking.status === BookingStatus.CANCELLED) {
        throw new BadRequestException('booking.cannot_delete_terminal');
      }
      if (lockedBooking.status !== BookingStatus.DRAFT || (await this.hasMoneyRecorded(manager, lockedBooking))) {
        throw new BadRequestException('booking.delete_requires_cancel');
      }

      await manager.update(Booking, { id, tenantId }, { deletedAt: new Date(), deletedBy: user.id });
      return lockedBooking;
    });

    await this.auditService.log({
      action: 'DELETE',
      entityName: 'Booking',
      entityId: id,
      userId: user.id,
      notes: reason,
    });

    await this.invalidateAvailability(booking);
  }

  private async hasMoneyRecorded(manager: EntityManager, booking: Booking): Promise<boolean> {
    if (Number(booking.amountPaid) > 0 || Number(booking.refundAmount) > 0) {
      return true;
    }
    // Voided entries and their reversals add up to nothing.
    const activeTransactions = await manager.count(Transaction, {
      where: { bookingId: booking.id, tenantId: booking.tenantId, voidedAt: IsNull(), reversalOfId: IsNull() },
    });
    return activeTransactions > 0;
  }

  async restore(id: string, skipAvailabilityCheck = false): Promise<Booking> {
    const tenantId = TenantContextService.getTenantIdOrThrow();

    await this.dataSource.transaction(async (manager) => {
      const booking = await manager.findOne(Booking, {
        where: { id, tenantId },
        withDeleted: true,
        lock: { mode: 'pessimistic_write' },
      });
      if (!booking?.deletedAt) {
        throw new NotFoundException('bookings.not_found');
      }

      await this.assertRestorable(manager, booking, skipAvailabilityCheck);
      await manager.update(Booking, { id, tenantId }, { deletedAt: null, deletedBy: null });
    });

    await this.auditService.log({
      action: 'RESTORE',
      entityName: 'Booking',
      entityId: id,
      newValues: { restored: true },
    });

    return this.findOne(id);
  }

  /** The slot may have been given away meanwhile. Drafts hold no slot: they are checked when they are confirmed. */
  private async assertRestorable(
    manager: EntityManager,
    booking: Booking,
    skipAvailabilityCheck: boolean,
  ): Promise<void> {
    const { id, tenantId, packageId, eventDate, startTime, durationMinutes, status } = booking;
    if (status !== BookingStatus.CONFIRMED || !startTime || durationMinutes <= 0) {
      return;
    }

    const schedule = await lockBookingSchedule(manager, tenantId, { eventDate, startTime, durationMinutes });
    if (!skipAvailabilityCheck) {
      await this.ensureNoStaffConflict({ packageId, eventDate, startTime, durationMinutes, manager });
      await assertAssignedStaffFree(manager, tenantId, id, schedule);
    }
  }

  async findDeleted(limit = 50): Promise<Booking[]> {
    return this.bookingRepository
      .createQueryBuilder('booking')
      .withDeleted()
      .andWhere('booking.deletedAt IS NOT NULL')
      .orderBy('booking.deletedAt', 'DESC')
      .take(limit)
      .getMany();
  }

  async checkAvailability(query: BookingAvailabilityQueryDto): Promise<BookingAvailabilityResponseDto> {
    const tenantId = TenantContextService.getTenantIdOrThrow();
    const staffAvailability = await this.staffConflictService.checkPackageStaffAvailability({
      packageId: query.packageId,
      eventDate: await parseBookingDate(this.dataSource.manager, tenantId, query.eventDate),
      startTime: query.startTime,
      durationMinutes: query.durationMinutes,
      excludeBookingId: query.excludeBookingId,
    });

    if (staffAvailability.ok) {
      return {
        available: true,
        conflictReasons: [],
      };
    }

    return {
      available: false,
      conflictReasons: [
        {
          code: BookingAvailabilityConflictCode.StaffConflict,
          message: 'Requested window has staff assignment conflict',
          details: {
            requiredStaffCount: staffAvailability.requiredStaffCount,
            eligibleCount: staffAvailability.eligibleCount,
            busyCount: staffAvailability.busyCount,
            availableCount: staffAvailability.availableCount,
          },
        },
      ],
    };
  }

  /**
   * Applies an RBAC filter so FIELD_STAFF can only see bookings where they are
   * explicitly assigned — either via the task_assignees join table or via the
   * legacy assigned_user_id column.
   */
  private applyFieldStaffFilter(qb: SelectQueryBuilder<Booking>, userId: string): void {
    qb.andWhere(
      `(EXISTS (
        SELECT 1
        FROM tasks t
        INNER JOIN task_assignees ta
          ON ta.task_id = t.id
          AND ta.tenant_id = t.tenant_id
        WHERE t.booking_id = booking.id
          AND t.tenant_id = booking."tenant_id"
          AND ta.user_id = :userId
      ) OR EXISTS (
        SELECT 1
        FROM tasks t
        WHERE t.booking_id = booking.id
          AND t.tenant_id = booking."tenant_id"
          AND t.assigned_user_id = :userId
      ))`,
      { userId },
    );
  }

  private async ensureNoStaffConflict(input: {
    packageId: string;
    eventDate: Date;
    startTime: string;
    durationMinutes: number;
    manager?: EntityManager;
  }): Promise<void> {
    const availability = await this.staffConflictService.checkPackageStaffAvailability(input);

    if (availability.ok) {
      return;
    }

    throw new ConflictException({
      code: 'booking.staff_conflict',
      details: {
        requiredStaffCount: availability.requiredStaffCount,
        eligibleCount: availability.eligibleCount,
        busyCount: availability.busyCount,
        availableCount: availability.availableCount,
      },
    });
  }
}
