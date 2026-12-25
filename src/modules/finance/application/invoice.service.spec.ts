import { NotFoundException } from '@nestjs/common';
import type { TestingModule } from '@nestjs/testing';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import type { MockRepository } from '../../../../test/helpers/mock-factories';
import { readPdfText } from '../../../../test/helpers/pdf-reader';
import { createRealI18n, mockRequestLanguage } from '../../../../test/helpers/real-i18n';
import { I18nService } from '../../../common/i18n';
import {
  createMockBooking,
  createMockInvoice,
  createMockRepository,
  mockTenantContext,
} from '../../../../test/helpers/mock-factories';
import { Booking } from '../../bookings/domain/entities/booking.entity';
import { BookingStatus } from '../../bookings/domain/enums/booking-status.enum';
import { TenantsService } from '../../tenants/application/tenants.service';
import type { Invoice } from '../domain/entities/invoice.entity';
import { InvoiceStatus } from '../domain/entities/invoice.entity';
import { Currency } from '../domain/enums/currency.enum';
import { InvoiceRepository } from '../infrastructure/invoice.repository';
import { InvoiceService } from './invoice.service';

describe('InvoiceService', () => {
  let service: InvoiceService;
  let invoiceRepo: MockRepository<Invoice>;
  let booking: Booking | null;
  let existingInvoice: Invoice | null;
  const manager = {
    findOne: jest.fn(async (entity: unknown) => (entity === Booking ? booking : existingInvoice)),
    create: jest.fn((_entity: unknown, data: Partial<Invoice>) => data),
    save: jest.fn(async (invoice: Partial<Invoice>) => ({ id: 'invoice-123', ...invoice })),
  };
  let tenantsService: { findOne: jest.Mock };
  let i18n: I18nService;
  const mockTenantId = 'tenant-123';

  const mockBooking = createMockBooking({
    id: 'booking-123',
    tenantId: mockTenantId,
    status: BookingStatus.CONFIRMED,
    subTotal: 1000,
    taxAmount: 100,
    totalPrice: 1100,
    eventDate: new Date('2024-06-15'),
    servicePackage: { name: 'Wedding Package' },
    client: { name: 'John Doe', email: 'john@example.com' },
  }) as unknown as Booking;

  const mockInvoice = createMockInvoice({
    id: 'invoice-123',
    tenantId: mockTenantId,
    bookingId: 'booking-123',
    invoiceNumber: 'INV-20240101-1234',
    status: InvoiceStatus.DRAFT,
    issueDate: new Date(),
    dueDate: new Date('2024-06-15'),
    items: [
      {
        description: 'Wedding Package',
        quantity: 1,
        unitPrice: 1000,
        amount: 1000,
      },
    ],
    subTotal: 1000,
    taxTotal: 100,
    totalAmount: 1100,
    currency: 'USD',
    booking: mockBooking,
  }) as unknown as Invoice;

  beforeAll(async () => {
    i18n = await createRealI18n();
  });
  afterEach(() => jest.restoreAllMocks());

  beforeEach(async () => {
    const mockInvoiceRepo = createMockRepository();
    booking = mockBooking;
    existingInvoice = null;
    jest.clearAllMocks();
    tenantsService = {
      findOne: jest.fn().mockResolvedValue({
        id: mockTenantId,
        name: 'ستوديو زينب',
        timezone: 'Asia/Baghdad',
        baseCurrency: Currency.IQD,
      }),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        InvoiceService,
        {
          provide: InvoiceRepository,
          useValue: mockInvoiceRepo,
        },
        {
          provide: DataSource,
          useValue: { transaction: (work: (m: typeof manager) => Promise<unknown>) => work(manager) },
        },
        {
          provide: TenantsService,
          useValue: tenantsService,
        },
        { provide: I18nService, useValue: i18n },
      ],
    }).compile();

    service = module.get<InvoiceService>(InvoiceService);
    invoiceRepo = module.get(InvoiceRepository);

    mockTenantContext(mockTenantId);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('createInvoice', () => {
    it('should create invoice for booking', async () => {
      const result = await service.createInvoice('booking-123');

      expect(manager.findOne).toHaveBeenCalledWith(Booking, {
        where: { id: 'booking-123', tenantId: 'tenant-123' },
        lock: { mode: 'pessimistic_write' },
      });
      expect(tenantsService.findOne).toHaveBeenCalledWith(mockTenantId);
      expect(result).toMatchObject({
        status: InvoiceStatus.DRAFT,
        subTotal: mockBooking.subTotal,
        taxTotal: mockBooking.taxAmount,
        totalAmount: mockBooking.totalPrice,
        currency: Currency.IQD,
      });
    });

    it('should return existing invoice if already exists', async () => {
      existingInvoice = mockInvoice;

      await expect(service.createInvoice('booking-123')).resolves.toEqual(mockInvoice);
      expect(manager.save).not.toHaveBeenCalled();
    });

    it.each([BookingStatus.DRAFT, BookingStatus.CANCELLED])('refuses a %s booking', async (status) => {
      booking = { ...mockBooking, status } as Booking;

      await expect(service.createInvoice('booking-123')).rejects.toThrow('invoice.booking_not_confirmed');
      expect(manager.save).not.toHaveBeenCalled();
    });

    it('retries with a new number when the random invoice number is taken', async () => {
      manager.save.mockRejectedValueOnce(Object.assign(new Error('duplicate key'), { code: '23505' }));

      await expect(service.createInvoice('booking-123')).resolves.toMatchObject({ id: 'invoice-123' });
      expect(manager.save).toHaveBeenCalledTimes(2);
    });

    it('should throw NotFoundException when booking not found', async () => {
      booking = null;

      await expect(service.createInvoice('non-existent')).rejects.toThrow(NotFoundException);
    });
  });

  describe('getInvoicePdf', () => {
    it('should generate PDF for invoice', async () => {
      invoiceRepo.findOne.mockResolvedValue(mockInvoice);

      const result = await service.getInvoicePdf('invoice-123');

      expect(invoiceRepo.findOne).toHaveBeenCalledWith({
        where: { id: 'invoice-123' },
        relations: ['booking', 'booking.client'],
      });
      expect(result).toBeInstanceOf(Uint8Array);
      // PDF should start with %PDF
      expect(result[0]).toBe(0x25); // %
      expect(result[1]).toBe(0x50); // P
      expect(result[2]).toBe(0x44); // D
      expect(result[3]).toBe(0x46); // F
    });

    /** The text of the PDF, with plain spaces and without the invisible direction marks around amounts. */
    const pdfText = async (invoice: Partial<Invoice>, language = 'en') => {
      mockRequestLanguage(language);
      invoiceRepo.findOne.mockResolvedValue({ ...mockInvoice, amountPaid: 0, balanceDue: 1100, ...invoice } as Invoice);
      const lines = await readPdfText(await service.getInvoicePdf('invoice-123'));
      return lines.map((line) => line.replace(/[\u200E\u200F]/g, '').replace(/\s/g, ' '));
    };
    const valueOf = (lines: string[], label: string) => lines[lines.lastIndexOf(label) + 1];

    it('prints the discount, so that the lines add up to the total', async () => {
      const lines = await pdfText({ totalAmount: 950 });
      expect(valueOf(lines, 'Discount')).toBe('-$150');
      expect(valueOf(lines, 'Total')).toBe('$950');
      expect(await pdfText({})).not.toContain('Discount');
    });

    it('shows the studio, the currency, what was paid and what is left', async () => {
      const lines = await pdfText({
        currency: 'IQD',
        totalAmount: 1500000,
        amountPaid: 500000,
        balanceDue: 1000000,
        status: InvoiceStatus.PARTIALLY_PAID,
      });
      expect(lines[0]).toBe('ستوديو زينب');
      expect(valueOf(lines, 'Status')).toBe('Partially paid');
      expect(valueOf(lines, 'Total')).toBe('IQD 1,500,000');
      expect(valueOf(lines, 'Amount paid')).toBe('IQD 500,000');
      expect(valueOf(lines, 'Balance due')).toBe('IQD 1,000,000');
    });

    it("dates the invoice in the studio's timezone", async () => {
      // 01:30 on 15 March in Baghdad.
      const lines = await pdfText({ issueDate: new Date('2026-03-14T22:30:00Z') });
      expect(valueOf(lines, 'Issue date')).toBe('2026-03-15');
    });

    it.each([
      ['en', 'Invoice', 'Balance due', 'Draft'],
      ['ar', 'فاتورة', 'المبلغ المتبقي', 'مسودة'],
      ['ku', 'پسوولە', 'پارەی ماوە', 'ڕەشنووس'],
      ['fr', 'Facture', 'Reste à payer', 'Brouillon'],
    ])('has its labels in the language of the request (%s)', async (language, ...labels) => {
      const lines = await pdfText({}, language);
      expect(lines).toEqual(expect.arrayContaining(labels));
      expect(lines.filter((line) => line.startsWith('pdf.'))).toEqual([]);
    });

    it.each([
      ['زينب عبد الله', 'زينب عبد الله'],
      ['ئاڤان ڕەسوڵ گەورە', 'ئاڤان ڕەسوڵ گەورە'],
      ['باقة الزفاف Premium 2026 (VIP)', 'باقة الزفاف Premium 2026 (VIP)'],
      ['Sara 🎉\n李', 'Sara \uFFFD \uFFFD'],
    ])('prints the client and package name %j', async (name, printed) => {
      const lines = await pdfText({
        booking: { ...mockBooking, client: { name, email: null } } as unknown as Booking,
        items: [{ description: name, quantity: 1, unitPrice: 1000, amount: 1000 }],
      });
      expect(valueOf(lines, 'Bill to')).toBe(printed);
      expect(valueOf(lines, 'Email')).toBe('-');
      expect(lines.filter((line) => line === printed)).toHaveLength(2);
    });

    it('should throw NotFoundException when invoice not found', async () => {
      invoiceRepo.findOne.mockResolvedValue(null);

      await expect(service.getInvoicePdf('non-existent')).rejects.toThrow(NotFoundException);
    });
  });
});
