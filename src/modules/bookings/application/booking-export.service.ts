import { Injectable, InternalServerErrorException, Logger } from '@nestjs/common';
import type { Response } from 'express';
import { DataSource } from 'typeorm';
import { ExportService } from '../../../common/services/export.service';
import { TenantContextService } from '../../../common/services/tenant-context.service';
import { toErrorMessage } from '../../../common/utils/error.util';
import { streamQueryRows } from '../../../common/utils/query-stream.util';
import { MathUtils } from '../../../common/utils/math.utils';
import { Transaction } from '../../finance/domain/entities/transaction.entity';
import { BookingExportFilterDto } from '../api/dto/booking-export-filter.dto';
import { BookingRepository } from '../infrastructure/booking.repository';
import type { BookingExportRow, ClientCsvRow } from './types/export.types';
import { applyBookingFilters } from '../domain/utils/booking-query-builder.util';
import { getTenantTimeZone } from '../domain/utils/booking-schedule.helper';
import { ClientsService } from '../../clients/application/clients.service';

@Injectable()
export class BookingExportService {
  private readonly logger = new Logger(BookingExportService.name);

  constructor(
    private readonly bookingRepository: BookingRepository,
    private readonly clientsService: ClientsService,
    private readonly exportService: ExportService,
    private readonly dataSource: DataSource,
  ) {}

  async exportBookingsToCSV(res: Response, filters?: BookingExportFilterDto): Promise<void> {
    try {
      const timeZone = await getTenantTimeZone(this.dataSource.manager, TenantContextService.getTenantIdOrThrow());
      const qb = this.buildBookingsExportQuery(timeZone, filters);
      const queryStream = await streamQueryRows(qb);

      const fields = [
        'id',
        'eventDate',
        'eventDay',
        'clientName',
        'clientEmail',
        'clientPhone',
        'package',
        'notes',
        'totalPrice',
        'processingTypes',
        'firstPaymentDate',
        'amountPaid',
        'remainingBalance',
        'paymentStatus',
        'status',
        'createdAt',
      ];

      await this.exportService.streamFromStream(
        res,
        queryStream,
        `bookings-export-${new Date().toISOString().split('T')[0]}.csv`,
        fields,
        (row) => this.mapBookingExportRow(row, timeZone),
      );
    } catch (error: unknown) {
      const message = toErrorMessage(error);
      this.logger.error(`Failed to export bookings CSV: ${message}`);
      throw new InternalServerErrorException('bookings.export_failed');
    }
  }

  private buildBookingsExportQuery(timeZone: string, filters?: BookingExportFilterDto) {
    const qb = this.bookingRepository
      .createQueryBuilder('booking')
      .leftJoin('booking.client', 'client')
      .leftJoin('booking.servicePackage', 'servicePackage')
      .leftJoin('booking.processingTypes', 'processingTypes')
      .leftJoin(
        Transaction,
        'paymentTx',
        'paymentTx.bookingId = booking.id AND paymentTx.tenantId = booking.tenantId AND paymentTx.amount > 0',
      )
      .select([
        'booking.id',
        'booking.eventDate',
        'booking.notes',
        'booking.totalPrice',
        'booking.amountPaid',
        'booking.paymentStatus',
        'booking.status',
        'booking.createdAt',
        'client.name',
        'client.email',
        'client.phone',
        'servicePackage.name',
      ])
      .addSelect("STRING_AGG(DISTINCT processingTypes.name, ', ')", 'processing_types')
      .addSelect('MIN(paymentTx.transactionDate)', 'first_payment_date')
      .groupBy('booking.id')
      .addGroupBy('booking.eventDate')
      .addGroupBy('booking.notes')
      .addGroupBy('booking.totalPrice')
      .addGroupBy('booking.amountPaid')
      .addGroupBy('booking.paymentStatus')
      .addGroupBy('booking.status')
      .addGroupBy('booking.createdAt')
      .addGroupBy('client.id')
      .addGroupBy('client.name')
      .addGroupBy('client.email')
      .addGroupBy('client.phone')
      .addGroupBy('servicePackage.id')
      .addGroupBy('servicePackage.name');

    if (filters) {
      applyBookingFilters(qb, filters, timeZone);
    }

    qb.orderBy('booking.createdAt', 'DESC');
    return qb;
  }

  private mapBookingExportRow(row: unknown, timeZone: string): BookingExportRow {
    const typedRow = row as {
      booking_id?: string;
      client_name?: string;
      client_email?: string;
      client_phone?: string;
      servicePackage_name?: string;
      booking_event_date?: string;
      booking_notes?: string;
      booking_total_price?: string;
      booking_amount_paid?: string;
      booking_payment_status?: string;
      booking_handover_type?: string;
      booking_status?: string;
      booking_created_at?: string;
      processing_types?: string;
      first_payment_date?: string;
    };
    const eventDate = typedRow.booking_event_date ? new Date(typedRow.booking_event_date) : null;
    const totalPrice = Number(typedRow.booking_total_price ?? 0);
    const amountPaid = Number(typedRow.booking_amount_paid ?? 0);
    const remainingBalance = Math.max(0, MathUtils.subtract(totalPrice, amountPaid));

    return {
      id: typedRow.booking_id ?? 'unknown',
      eventDate: eventDate ? eventDate.toISOString() : '',
      eventDay: eventDate ? new Intl.DateTimeFormat('ar-IQ', { weekday: 'long', timeZone }).format(eventDate) : '',
      clientName: typedRow.client_name ?? '',
      clientEmail: typedRow.client_email ?? '',
      clientPhone: typedRow.client_phone ?? '',
      package: typedRow.servicePackage_name ?? '',
      notes: typedRow.booking_notes ?? '',
      totalPrice,
      processingTypes: typedRow.processing_types ?? '',
      firstPaymentDate: typedRow.first_payment_date ? new Date(typedRow.first_payment_date).toISOString() : '',
      amountPaid,
      remainingBalance,
      paymentStatus: typedRow.booking_payment_status ?? 'UNPAID',
      status: typedRow.booking_status ?? 'UNKNOWN',
      createdAt: typedRow.booking_created_at ? new Date(typedRow.booking_created_at).toISOString() : '',
    };
  }

  async exportClientsToCSV(res: Response): Promise<void> {
    const queryStream = await this.clientsService.getClientExportStream();

    const fields = ['id', 'name', 'email', 'phone', 'notes', 'bookingCount', 'createdAt'];

    const transformFn = (row: unknown): ClientCsvRow => {
      const typedRow = row as {
        client_id?: string;
        client_name?: string;
        client_email?: string;
        client_phone?: string;
        client_notes?: string;
        client_created_at?: string;
        bookingCount?: string | number;
      };

      return {
        id: typedRow.client_id ?? 'unknown',
        name: typedRow.client_name ?? '',
        email: typedRow.client_email ?? '',
        phone: typedRow.client_phone ?? '',
        notes: typedRow.client_notes ?? '',
        bookingCount: Number(typedRow.bookingCount ?? 0),
        createdAt: typedRow.client_created_at ? new Date(typedRow.client_created_at) : new Date(),
      };
    };

    await this.exportService.streamFromStream(
      res,
      queryStream,
      `clients-export-${new Date().toISOString().split('T')[0]}.csv`,
      fields,
      transformFn,
    );
  }
}
