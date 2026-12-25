import { AuditPublisher } from '../../audit/application/audit.publisher';
import { BadRequestException, ConflictException, Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { EventBus } from '@nestjs/cqrs';
import { DataSource, EntityManager, In } from 'typeorm';
import { AvailabilityCacheOwnerService } from '../../../common/cache/availability-cache-owner.service';
import { BUSINESS_CONSTANTS } from '../../../common/constants/business.constants';
import { OutboxEvent } from '../../../common/entities/outbox-event.entity';
import { TenantContextService } from '../../../common/services/tenant-context.service';
import { toErrorMessage } from '../../../common/utils/error.util';
import { MathUtils } from '../../../common/utils/math.utils';
import { CatalogService } from '../../catalog/application/catalog.service';
import { Client } from '../../clients/domain/entities/client.entity';
import { ClientCreatedEvent } from '../../clients/domain/events/client.events';
import { ClientRepository } from '../../clients/infrastructure/client.repository';
import { FINANCE_POSTING_PORT, type FinancePostingPort } from '../../finance/application/ports/finance-posting.port';
import { Transaction } from '../../finance/domain/entities/transaction.entity';
import { PaymentStatus } from '../../finance/domain/enums/payment-status.enum';
import { TransactionType } from '../../finance/domain/enums/transaction-type.enum';
import { BookingIntakeDto, BookingIntakeResponseDto } from '../api/dto/booking-intake.dto';
import { Booking } from '../domain/entities/booking.entity';
import { ProcessingType } from '../domain/entities/processing-type.entity';
import { BookingStatus } from '../domain/enums/booking-status.enum';
import { BookingCreatedEvent } from '../domain/events/booking-created.event';
import { PaymentRecordedEvent } from '../domain/events/payment-recorded.event';
import { BookingRepository } from '../infrastructure/booking.repository';
import { ProcessingTypeRepository } from '../infrastructure/processing-type.repository';
import { BookingPriceCalculator } from '../domain/utils/booking-price.calculator';
import { parseBookingDate } from '../domain/utils/booking-schedule.helper';
import { StaffConflictService } from './staff-conflict.service';

type IntakePricing = ReturnType<typeof BookingPriceCalculator.calculate>;

type IntakeClientSnapshot = {
  id: string;
  email: string;
  name: string;
  phone: string | undefined;
  tags: string[];
  createdAt: Date;
  isNew: boolean;
};

type IntakeTxResult = {
  client: IntakeClientSnapshot;
  bookingId: string;
  bookingCreatedAt: Date;
  depositTransactionId: string | undefined;
  depositTx: Transaction | undefined;
};

@Injectable()
export class BookingIntakeService {
  private readonly logger = new Logger(BookingIntakeService.name);

  constructor(
    private readonly dataSource: DataSource,
    _bookingRepository: BookingRepository,
    _clientRepository: ClientRepository,
    private readonly catalogService: CatalogService,
    @Inject(FINANCE_POSTING_PORT) private readonly financeService: FinancePostingPort,
    private readonly staffConflictService: StaffConflictService,
    private readonly eventBus: EventBus,
    private readonly processingTypeRepository: ProcessingTypeRepository,
    private readonly availabilityCacheOwner: AvailabilityCacheOwnerService,
    private readonly auditPublisher: AuditPublisher,
  ) {}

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

  private validateIntakeClient(dto: BookingIntakeDto): void {
    if (!dto.client.clientId && !dto.client.name) {
      throw new BadRequestException('intake.client_required');
    }
    if (dto.client.clientId && dto.client.name) {
      throw new BadRequestException('intake.client_ambiguous');
    }
  }

  private validateIntakeRates(dto: BookingIntakeDto): { taxRate: number; depositPercentage: number } {
    const taxRate = dto.taxRate ?? 0;
    if (taxRate < 0 || taxRate > BUSINESS_CONSTANTS.BOOKING.MAX_TAX_RATE_PERCENT) {
      throw new BadRequestException('booking.invalid_tax_rate');
    }

    const depositPercentage = dto.depositPercentage ?? 0;
    if (depositPercentage < 0 || depositPercentage > 100) {
      throw new BadRequestException('booking.invalid_deposit_percentage');
    }

    return { taxRate, depositPercentage };
  }

  private async assertIntakeAvailability(
    dto: BookingIntakeDto,
    eventDate: Date,
    durationMinutes: number,
  ): Promise<void> {
    if (!dto.startTime || durationMinutes <= 0 || dto.skipAvailabilityCheck) {
      return;
    }

    const availability = await this.staffConflictService.checkPackageStaffAvailability({
      packageId: dto.packageId,
      eventDate,
      startTime: dto.startTime,
      durationMinutes,
    });
    if (!availability.ok) {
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

  private async resolveProcessingTypes(
    dto: BookingIntakeDto,
    tenantId: string,
  ): Promise<{ selectedProcessingTypes: ProcessingType[]; processingTypeTotal: number }> {
    const processingTypeIds = dto.processingTypeIds ?? [];
    if (processingTypeIds.length === 0) {
      return { selectedProcessingTypes: [], processingTypeTotal: 0 };
    }

    const uniqueProcessingTypeIds = Array.from(new Set(processingTypeIds));
    const processingTypesForPrice = await this.processingTypeRepository.find({
      where: { id: In(uniqueProcessingTypeIds), tenantId },
    });
    const selectedProcessingTypes = this.validateProcessingTypeSelection(
      processingTypeIds,
      processingTypesForPrice,
      dto.packageId,
    );
    const processingTypeTotal = selectedProcessingTypes.reduce(
      (sum, pt) => MathUtils.add(sum, Number(pt.price) || 0),
      0,
    );
    return { selectedProcessingTypes, processingTypeTotal };
  }

  private async resolveOrCreateClient(
    manager: EntityManager,
    dto: BookingIntakeDto,
    tenantId: string,
  ): Promise<{ client: Client; isNew: boolean }> {
    if (dto.client.clientId) {
      const found = await manager.findOne(Client, {
        where: { id: dto.client.clientId, tenantId },
      });
      if (!found) {
        throw new NotFoundException('intake.client_not_found');
      }
      return { client: found, isNew: false };
    }

    let client = manager.create(Client, {
      tenantId,
      name: dto.client.name!,
      email: dto.client.email ?? undefined,
      phone: dto.client.phone ?? undefined,
      phone2: dto.client.phone2 ?? undefined,
      notes: dto.client.clientNotes ?? undefined,
      tags: [],
    });
    client = await manager.save(Client, client);

    await manager.save(OutboxEvent, {
      aggregateId: client.id,
      aggregateType: 'Client',
      type: 'ClientCreatedEvent',
      tenantId,
      occurredAt: client.createdAt,
      payload: {
        clientId: client.id,
        tenantId,
        email: client.email ?? '',
        firstName: (client.name ?? '').split(' ')[0] || client.name,
        lastName: (client.name ?? '').split(' ').slice(1).join(' ') || '',
        phone: client.phone,
        tags: client.tags ?? [],
        createdAt: client.createdAt,
      },
    });

    return { client, isNew: true };
  }

  private async createBookingInTx(
    manager: EntityManager,
    params: {
      tenantId: string;
      dto: BookingIntakeDto;
      client: Client;
      eventDate: Date;
      durationMinutes: number;
      pricing: IntakePricing;
      selectedProcessingTypes: ProcessingType[];
      packageName: string;
    },
  ): Promise<Booking> {
    const { tenantId, dto, client, eventDate, durationMinutes, pricing, selectedProcessingTypes, packageName } = params;

    let booking = manager.create(Booking, {
      tenantId,
      clientId: client.id,
      packageId: dto.packageId,
      eventDate,
      startTime: dto.startTime ?? undefined,
      durationMinutes,
      notes: dto.notes ?? undefined,
      locationLink: dto.locationLink ?? undefined,
      subTotal: pricing.subTotal,
      discountAmount: pricing.discountAmount,
      taxRate: pricing.taxRate,
      taxAmount: pricing.taxAmount,
      totalPrice: pricing.totalPrice,
      depositPercentage: pricing.depositPercentage,
      depositAmount: pricing.depositAmount,
      amountPaid: 0,
      refundAmount: 0,
      status: BookingStatus.DRAFT,
      paymentStatus: PaymentStatus.UNPAID,
    });

    booking = await manager.save(Booking, booking);

    if ((dto.processingTypeIds?.length ?? 0) > 0) {
      booking.processingTypes = selectedProcessingTypes;
      booking = await manager.save(Booking, booking);
    } else {
      booking.processingTypes = [];
    }

    await manager.save(OutboxEvent, {
      aggregateId: booking.id,
      aggregateType: 'Booking',
      type: 'BookingCreatedEvent',
      tenantId,
      occurredAt: booking.createdAt,
      payload: {
        bookingId: booking.id,
        tenantId,
        clientId: client.id,
        clientEmail: client.email ?? '',
        clientName: client.name ?? '',
        packageId: dto.packageId,
        packageName,
        totalPrice: pricing.totalPrice,
        assignedUserId: null,
        eventDate,
        createdAt: booking.createdAt,
      },
    });

    return booking;
  }

  private async recordOptionalDepositInTx(
    manager: EntityManager,
    params: {
      tenantId: string;
      dto: BookingIntakeDto;
      booking: Booking;
      client: Client;
      eventDate: Date;
      pricing: IntakePricing;
    },
  ): Promise<{ depositTransactionId: string | undefined; depositTx: Transaction | undefined }> {
    const deposit = params.dto.deposit;
    if (deposit == null || deposit.amount <= 0) {
      return { depositTransactionId: undefined, depositTx: undefined };
    }

    const { tenantId, booking, client, eventDate, pricing } = params;
    const depositTransaction = await this.financeService.createTransactionWithManager(manager, {
      type: TransactionType.INCOME,
      amount: deposit.amount,
      description: `Deposit for booking by ${client.name ?? 'Client'} — ${deposit.paymentMethod}`,
      bookingId: booking.id,
      category: 'Booking Deposit',
      transactionDate: deposit.transactionDate ? new Date(deposit.transactionDate) : new Date(),
      paymentMethod: deposit.paymentMethod,
      ...(deposit.reference ? { reference: deposit.reference } : {}),
    });

    const newAmountPaid = MathUtils.add(0, deposit.amount);
    booking.amountPaid = newAmountPaid;
    const newPaymentStatus = booking.derivePaymentStatus();

    await manager.update(
      Booking,
      { id: booking.id, tenantId },
      { amountPaid: newAmountPaid, paymentStatus: newPaymentStatus, updatedAt: new Date() },
    );

    await manager.save(OutboxEvent, {
      aggregateId: booking.id,
      aggregateType: 'Booking',
      type: 'PaymentRecordedEvent',
      tenantId,
      occurredAt: new Date(),
      payload: {
        bookingId: booking.id,
        tenantId,
        clientEmail: client.email ?? '',
        clientName: client.name ?? '',
        eventDate,
        amount: deposit.amount,
        paymentMethod: deposit.paymentMethod,
        reference: deposit.reference ?? '',
        totalPrice: pricing.totalPrice,
        amountPaid: newAmountPaid,
      },
    });

    return { depositTransactionId: depositTransaction.id, depositTx: depositTransaction };
  }

  private publishPostCommitEvents(params: {
    tenantId: string;
    dto: BookingIntakeDto;
    result: IntakeTxResult;
    packageName: string;
    eventDate: Date;
    pricing: IntakePricing;
  }): void {
    const { tenantId, dto, result, packageName, eventDate, pricing } = params;
    const { client } = result;

    if (client.isNew) {
      this.eventBus.publish(
        new ClientCreatedEvent(
          client.id,
          tenantId,
          client.email,
          client.name.split(' ')[0] || client.name,
          client.name.split(' ').slice(1).join(' ') || '',
          client.phone,
          client.tags,
          client.createdAt,
        ),
      );
    }

    this.eventBus.publish(
      new BookingCreatedEvent(
        result.bookingId,
        tenantId,
        client.id,
        client.email,
        client.name,
        dto.packageId,
        packageName,
        pricing.totalPrice,
        null,
        eventDate,
        result.bookingCreatedAt,
      ),
    );

    const depositForEvent = dto.deposit;
    if (depositForEvent != null && depositForEvent.amount > 0) {
      this.eventBus.publish(
        new PaymentRecordedEvent(
          result.bookingId,
          tenantId,
          client.email,
          client.name,
          eventDate,
          depositForEvent.amount,
          depositForEvent.paymentMethod,
          depositForEvent.reference ?? '',
          pricing.totalPrice,
          depositForEvent.amount,
        ),
      );
    }
  }

  private async invalidateAvailabilityAfterIntake(
    tenantId: string,
    packageId: string,
    eventDate: Date,
    bookingId: string,
    clientId: string,
  ): Promise<void> {
    try {
      const eventDateStr = eventDate.toISOString().split('T')[0];
      if (eventDateStr) {
        await this.availabilityCacheOwner.delAvailability(tenantId, packageId, eventDateStr);
      }
      this.logger.debug(`[BookingIntake] Booking ${bookingId} created for client ${clientId}`);
    } catch (err) {
      const message = toErrorMessage(err);
      this.logger.warn(`[BookingIntake] Post-commit cache invalidation failed: ${message}`);
    }
  }

  /**
   * Performs the full booking intake in a single database transaction.
   *
   * All writes — client creation (if needed), booking creation, processing
   * type attachment, and optional deposit recording — are committed or rolled
   * back atomically. No partial state can remain in the database.
   */
  async intake(dto: BookingIntakeDto): Promise<BookingIntakeResponseDto> {
    const tenantId = TenantContextService.getTenantIdOrThrow();

    this.validateIntakeClient(dto);

    const pkg = await this.catalogService.findPackageById(dto.packageId);

    const eventDate = await parseBookingDate(this.dataSource.manager, tenantId, dto.eventDate);
    const oneHourFromNow = new Date(Date.now() + BUSINESS_CONSTANTS.BOOKING.MIN_LEAD_TIME_MS);
    if (eventDate < oneHourFromNow) {
      throw new BadRequestException('booking.event_date_must_be_future');
    }

    const { taxRate, depositPercentage } = this.validateIntakeRates(dto);
    await this.assertIntakeAvailability(dto, eventDate, pkg.durationMinutes);

    const { selectedProcessingTypes, processingTypeTotal } = await this.resolveProcessingTypes(dto, tenantId);

    const pricing = BookingPriceCalculator.calculate({
      packagePrice: MathUtils.add(Number(pkg.price), processingTypeTotal),
      taxRate,
      depositPercentage,
      discountAmount: dto.discountAmount ?? 0,
    });
    if (dto.deposit && dto.deposit.amount > pricing.totalPrice) {
      throw new BadRequestException('booking.payment_exceeds_balance_due');
    }

    const result = await this.dataSource.transaction(async (manager): Promise<IntakeTxResult> => {
      const { client, isNew } = await this.resolveOrCreateClient(manager, dto, tenantId);
      const booking = await this.createBookingInTx(manager, {
        tenantId,
        dto,
        client,
        eventDate,
        durationMinutes: pkg.durationMinutes,
        pricing,
        selectedProcessingTypes,
        packageName: pkg.name,
      });
      const deposit = await this.recordOptionalDepositInTx(manager, {
        tenantId,
        dto,
        booking,
        client,
        eventDate,
        pricing,
      });

      return {
        client: {
          id: client.id,
          email: client.email ?? '',
          name: client.name ?? '',
          phone: client.phone ?? undefined,
          tags: client.tags ?? [],
          createdAt: client.createdAt,
          isNew,
        },
        bookingId: booking.id,
        bookingCreatedAt: booking.createdAt,
        depositTransactionId: deposit.depositTransactionId,
        depositTx: deposit.depositTx,
      };
    });

    await this.auditPublisher.log({
      action: 'CREATE',
      entityName: 'Booking',
      entityId: result.bookingId,
      newValues: { eventDate, totalPrice: pricing.totalPrice },
    });
    if (result.depositTx) {
      await this.financeService.notifyTransactionCreated(result.depositTx);
    }

    this.publishPostCommitEvents({
      tenantId,
      dto,
      result,
      packageName: pkg.name,
      eventDate,
      pricing,
    });

    await this.invalidateAvailabilityAfterIntake(
      tenantId,
      dto.packageId,
      eventDate,
      result.bookingId,
      result.client.id,
    );

    return {
      clientId: result.client.id,
      bookingId: result.bookingId,
      depositTransactionId: result.depositTransactionId,
    };
  }
}
