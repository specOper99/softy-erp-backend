import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { AcceptLanguageResolver, I18nJsonLoader, I18nModule } from 'nestjs-i18n';
import { join } from 'node:path';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { createMockInvoice } from '../../../../test/helpers/mock-factories';
import { readPdfText } from '../../../../test/helpers/pdf-reader';
import { ResourceOwnershipGuard, RolesGuard } from '../../../common/guards';
import { JwtAuthGuard } from '../../auth/infrastructure/guards/jwt-auth.guard';
import { MfaRequiredGuard } from '../../auth/infrastructure/guards/mfa-required.guard';
import { TenantsService } from '../../tenants/application/tenants.service';
import { InvoiceService } from '../application/invoice.service';
import { InvoiceRepository } from '../infrastructure/invoice.repository';
import { InvoiceController } from './invoice.controller';

describe('GET /invoices/:id/pdf', () => {
  let app: INestApplication;

  beforeAll(async () => {
    const open = { canActivate: () => true };
    const invoice = {
      ...createMockInvoice({ invoiceNumber: 'INV-1' }),
      amountPaid: 0,
      balanceDue: 1100,
      booking: { client: { name: 'زينب عبد الله' } },
    };
    const module = await Test.createTestingModule({
      imports: [
        // As in AppModule.
        I18nModule.forRoot({
          fallbackLanguage: 'en',
          loader: I18nJsonLoader,
          loaderOptions: { path: join(__dirname, '../../../common/i18n/translations'), watch: false },
          resolvers: [AcceptLanguageResolver],
        }),
      ],
      controllers: [InvoiceController],
      providers: [
        InvoiceService,
        { provide: InvoiceRepository, useValue: { findOne: async () => invoice } },
        { provide: TenantsService, useValue: { findOne: async () => ({ name: 'Studio', timezone: 'Asia/Baghdad' }) } },
        { provide: DataSource, useValue: {} },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue(open)
      .overrideGuard(MfaRequiredGuard)
      .useValue(open)
      .overrideGuard(RolesGuard)
      .useValue(open)
      .overrideGuard(ResourceOwnershipGuard)
      .useValue(open)
      .compile();
    app = await module.createNestApplication().init();
  });
  afterAll(async () => app?.close());

  // The frontend sends its bare locale code; browsers and other clients send lists.
  it.each([
    ['ar', 'فاتورة'],
    ['ku', 'پسوولە'],
    ['fr', 'Facture'],
    ['en', 'Invoice'],
    ['ar-IQ,ar;q=0.9,en;q=0.8', 'فاتورة'],
    ['de', 'Invoice'],
  ])('answers Accept-Language: %s with a PDF titled %s', async (language, title) => {
    const response = await request(app.getHttpServer())
      .get('/invoices/3f0f3c5e-6a4b-4c57-9a53-0d1c1a7f3b11/pdf')
      .set('Accept-Language', language)
      .responseType('blob')
      .expect(200)
      .expect('Content-Type', 'application/pdf');

    const lines = await readPdfText(response.body as Buffer);
    expect(lines.slice(0, 2)).toEqual(['Studio', title]);
    expect(lines).toContain('زينب عبد الله');
  });
});
