import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { format } from 'date-fns';
import { DataSource, EntityManager } from 'typeorm';
import { I18nContext, I18nService } from '../../../common/i18n';
import { PDF_COLORS, PdfWriter, formatPdfMoney } from '../../../common/services/pdf/pdf-writer';
import { TenantContextService } from '../../../common/services/tenant-context.service';
import { isPostgresUniqueViolation } from '../../../common/utils/error.util';
import { MathUtils } from '../../../common/utils/math.utils';
import { Booking } from '../../bookings/domain/entities/booking.entity';
import { BookingStatus } from '../../bookings/domain/enums/booking-status.enum';
import { TenantsService } from '../../tenants/application/tenants.service';
import { Invoice, InvoiceStatus } from '../domain/entities/invoice.entity';
import { Currency } from '../domain/enums/currency.enum';
import { calendarDateInZone, resolveTimeZone } from '../domain/helpers/calendar-date.util';

import { InvoiceRepository } from '../infrastructure/invoice.repository';

/** Invoice number prefix for identification */
const INVOICE_NUMBER_PREFIX = 'INV';

@Injectable()
export class InvoiceService {
  constructor(
    private readonly invoiceRepository: InvoiceRepository,
    private readonly tenantsService: TenantsService,
    private readonly dataSource: DataSource,
    private readonly i18n: I18nService,
  ) {}

  /**
   * Generates a cryptographically secure invoice number.
   * Format: INV-YYYYMMDD-XXXXXX (6 hex chars = 16.7M combinations per day)
   */
  private generateInvoiceNumber(): string {
    const datePart = format(new Date(), 'yyyyMMdd');
    // Use crypto.randomBytes for secure randomness instead of Math.random()
    const randomPart = randomBytes(3).toString('hex').toUpperCase();
    return `${INVOICE_NUMBER_PREFIX}-${datePart}-${randomPart}`;
  }

  async findByBookingId(bookingId: string): Promise<Invoice | null> {
    const tenantId = TenantContextService.getTenantIdOrThrow();
    return this.invoiceRepository.findOne({ where: { bookingId, tenantId } }) ?? null;
  }

  /** Returns the booking's invoice, creating it if there is none. Only a confirmed booking can get a new one. */
  async createInvoice(bookingId: string): Promise<Invoice> {
    const tenantId = TenantContextService.getTenantIdOrThrow();
    const tenant = await this.tenantsService.findOne(tenantId);
    const currency = tenant.baseCurrency || Currency.USD;

    const MAX_INVOICE_NUMBER_RETRIES = 3;
    let lastError: unknown;

    // One transaction per attempt: a unique violation leaves the transaction it happened in unusable.
    for (let attempt = 0; attempt < MAX_INVOICE_NUMBER_RETRIES; attempt++) {
      try {
        return await this.dataSource.transaction((manager) =>
          this.createInvoiceInTx(manager, tenantId, bookingId, currency),
        );
      } catch (error) {
        // The booking is locked, so this can only be another booking with the same random number.
        if (!isPostgresUniqueViolation(error)) throw error;
        lastError = error;
      }
    }

    throw lastError;
  }

  private async createInvoiceInTx(
    manager: EntityManager,
    tenantId: string,
    bookingId: string,
    currency: Currency,
  ): Promise<Invoice> {
    // Locked on its own, because Postgres cannot lock the optional side of the joins below.
    const locked = await manager.findOne(Booking, {
      where: { id: bookingId, tenantId },
      lock: { mode: 'pessimistic_write' },
    });
    const booking =
      locked &&
      (await manager.findOne(Booking, {
        where: { id: bookingId, tenantId },
        relations: ['client', 'servicePackage'],
      }));

    if (!booking) {
      throw new NotFoundException({
        code: 'invoice.booking_not_found',
        args: { bookingId },
      });
    }

    const existingInvoice = await manager.findOne(Invoice, { where: { bookingId, tenantId } });
    if (existingInvoice) {
      return existingInvoice;
    }

    if (booking.status !== BookingStatus.CONFIRMED && booking.status !== BookingStatus.COMPLETED) {
      throw new ConflictException('invoice.booking_not_confirmed');
    }

    const amountPaid = Math.max(0, Number(booking.amountPaid || 0));
    const balanceDue = Math.max(0, Number(booking.totalPrice) - amountPaid);
    const status =
      balanceDue === 0 ? InvoiceStatus.PAID : amountPaid > 0 ? InvoiceStatus.PARTIALLY_PAID : InvoiceStatus.DRAFT;

    const invoice = manager.create(Invoice, {
      tenantId,
      bookingId: booking.id,
      clientId: booking.clientId,
      booking,
      client: booking.client,
      invoiceNumber: this.generateInvoiceNumber(),
      status,
      issueDate: new Date(),
      dueDate: new Date(booking.eventDate),
      paidDate: balanceDue === 0 ? new Date() : null,
      items: [
        {
          description: booking.servicePackage.name,
          quantity: 1,
          unitPrice: booking.subTotal,
          amount: booking.subTotal,
        },
      ],
      subTotal: booking.subTotal,
      taxRate: booking.taxRate,
      taxTotal: booking.taxAmount,
      totalAmount: booking.totalPrice,
      amountPaid,
      balanceDue,
      currency,
    });
    return manager.save(invoice);
  }

  async getInvoicePdf(invoiceId: string): Promise<Uint8Array> {
    const invoice = await this.invoiceRepository.findOne({
      where: { id: invoiceId },
      relations: ['booking', 'booking.client'],
    });

    if (!invoice) {
      throw new NotFoundException({
        code: 'finance.invoice_not_found',
        args: { id: invoiceId },
      });
    }

    const tenant = await this.tenantsService.findOne(invoice.tenantId);
    const timeZone = resolveTimeZone(tenant.timezone);
    const language = I18nContext.current()?.lang ?? 'en';
    const label = (key: string): string => this.i18n.translate(`pdf.${key}`, { lang: language });
    const money = (amount: number): string => formatPdfMoney(Number(amount), invoice.currency, language);

    const pdf = await PdfWriter.create({ studioName: tenant.name, title: label('invoice'), language });
    pdf.details([
      [label('invoice_number'), invoice.invoiceNumber],
      [label('issue_date'), calendarDateInZone(invoice.issueDate, timeZone)],
      [label('due_date'), calendarDateInZone(invoice.dueDate, timeZone)],
      [
        label('status'),
        {
          text: label(`invoice_status.${invoice.status}`),
          bold: true,
          color: invoice.status === InvoiceStatus.PAID ? PDF_COLORS.good : PDF_COLORS.bad,
        },
      ],
      [label('bill_to'), invoice.booking?.client?.name || '-'],
      [label('email'), invoice.booking?.client?.email || '-'],
    ]);
    pdf.space(20);

    pdf.table(
      [
        { header: label('description'), width: 4 },
        { header: label('quantity'), width: 1, numeric: true },
        { header: label('unit_price'), width: 2, numeric: true },
        { header: label('amount'), width: 2, numeric: true },
      ],
      invoice.items.map((item) => [
        item.description,
        item.quantity.toString(),
        money(item.unitPrice),
        money(item.amount),
      ]),
    );
    pdf.space(20);

    // The invoice has no discount column: it is whatever separates subtotal + tax from the total.
    const discount = MathUtils.subtract(MathUtils.add(invoice.subTotal, invoice.taxTotal), invoice.totalAmount);
    pdf.details(
      [
        [label('subtotal'), money(invoice.subTotal)],
        ...(discount > 0 ? [[label('discount'), money(-discount)] satisfies [string, string]] : []),
        [label('tax'), money(invoice.taxTotal)],
        [label('total'), { text: money(invoice.totalAmount), bold: true, size: 12 }],
        [label('amount_paid'), money(invoice.amountPaid)],
        [label('balance_due'), { text: money(invoice.balanceDue), bold: true, size: 12 }],
      ],
      { summary: true },
    );
    pdf.space(30);
    pdf.line({ text: label('thank_you') });

    return pdf.save();
  }
}
