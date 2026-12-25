import { ConfigService } from '@nestjs/config';
import type { ISendMailOptions, MailerService } from '@nestjs-modules/mailer';
import type { I18nService } from '../../../common/i18n';
import { TenantContextService } from '../../../common/services/tenant-context.service';
import { createMailerOptions } from '../mail.module';
import { MailSenderService } from './mail-sender.service';
import { MailTemplateService } from './mail-template.service';

type RenderedMail = { data: ISendMailOptions & { html?: string } };

/** Renders with the real templates and the real strict adapter; nothing is sent. */
describe('MailSenderService', () => {
  const config = new ConfigService({ MAIL_USER: 'user', COMPANY_NAME: 'Fallback Studio' });
  const mailerOptions = createMailerOptions(config);
  let sent: Array<ISendMailOptions & { html?: string }>;
  let service: MailSenderService;

  beforeEach(() => {
    sent = [];
    const mailer = {
      sendMail: async (options: ISendMailOptions) => {
        const mail: RenderedMail = { data: { ...options } };
        await new Promise<void>((resolve, reject) => {
          mailerOptions.template!.adapter!.compile(
            mail,
            (error?: unknown) => (error ? reject(error as Error) : resolve()),
            mailerOptions,
          );
        });
        sent.push(mail.data);
      },
    };
    service = new MailSenderService(
      mailer as unknown as MailerService,
      config,
      new MailTemplateService(config),
      { translate: (key: string) => key } as unknown as I18nService,
      { fire: (send: () => Promise<unknown>) => send() } as never,
      { findOne: async () => ({ name: 'Baghdad Studio', baseCurrency: 'EUR' }) } as never,
    );
  });

  const receipt = {
    clientName: 'Ada',
    to: 'ada@example.com',
    bookingId: 'booking-1',
    eventDate: new Date('2030-06-15T00:00:00Z'),
    amount: 300,
    paymentMethod: 'Cash',
    reference: '',
    totalPrice: 1000,
    amountPaid: 500,
    paidAt: new Date('2030-01-02T00:00:00Z'),
  };

  it('sends a receipt with the running balance in the studio currency', async () => {
    await TenantContextService.run('tenant-1', () => service.sendPaymentReceipt(receipt));

    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ to: 'ada@example.com', subject: 'email.subjects.paymentReceived' });
    const html = sent[0]!.html!;
    expect(html).toContain('Amount Paid: €300.00');
    expect(html).toContain('Total: €1,000.00');
    expect(html).toContain('Previously Paid: €200.00');
    expect(html).toContain('Remaining Balance: €500.00');
    expect(html).toContain('Baghdad Studio');
    expect(html).not.toContain('$');
    expect(html).not.toContain('fully paid');
  });

  it('says so when the booking is fully paid', async () => {
    await TenantContextService.run('tenant-1', () => service.sendPaymentReceipt({ ...receipt, amountPaid: 1000 }));

    expect(sent[0]!.html).toContain('fully paid');
  });

  it('sends a cancellation that tells money already refunded from money kept', async () => {
    const cancellation = {
      clientName: 'Ada',
      to: 'ada@example.com',
      bookingId: 'booking-1',
      eventDate: new Date('2030-06-15T00:00:00Z'),
      cancelledAt: new Date('2030-06-01T00:00:00Z'),
      daysBeforeEvent: 14,
      cancellationReason: 'Client changed plans',
      amountPaid: 0,
      refundAmount: 0,
      refundPercentage: 0,
    };
    await TenantContextService.run('tenant-1', async () => {
      await service.sendCancellationEmail(cancellation);
      await service.sendCancellationEmail({
        ...cancellation,
        amountPaid: 500,
        refundAmount: 250,
      });
    });

    expect(sent[0]!.subject).toBe('email.subjects.bookingCancelled');
    expect(sent[0]!.html).toContain('Client changed plans');
    expect(sent[0]!.html).not.toMatch(/refunded/);
    expect(sent[1]!.html).toContain('Already refunded to you: €250.00');
    expect(sent[1]!.html).toContain('Paid and not refunded: €500.00');
    expect(sent[1]!.html).not.toMatch(/will be processed|business days/);
  });

  it.each(['', '  '])('skips the mail when the client has no address (%j)', async (to) => {
    const result = await TenantContextService.run('tenant-1', () => service.sendPaymentReceipt({ ...receipt, to }));

    expect(result.success).toBe(false);
    expect(sent).toHaveLength(0);
  });
});
