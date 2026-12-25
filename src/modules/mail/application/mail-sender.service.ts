import { ISendMailOptions, MailerService } from '@nestjs-modules/mailer';
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import * as CircuitBreaker from 'opossum';
import pRetry from 'p-retry';
import { Repository } from 'typeorm';
import { I18nService } from '../../../common/i18n';
import { TenantContextService } from '../../../common/services/tenant-context.service';
import { MathUtils } from '../../../common/utils/math.utils';
import { redactEmail } from '../../../common/utils/error.util';
import { Tenant } from '../../tenants/domain/entities/tenant.entity';
import {
  BookingEmailData,
  BookingRescheduledStaffEmailData,
  CancellationEmailData,
  EmailResult,
  EmailVerificationEmailData,
  MagicLinkEmailData,
  NewDeviceLoginEmailData,
  PasswordResetEmailData,
  PaymentReceiptEmailData,
  PayrollEmailData,
  SuspiciousActivityEmailData,
  TaskAssignmentEmailData,
} from './mail.types';
import { MailTemplateService } from './mail-template.service';

@Injectable()
export class MailSenderService {
  private readonly logger = new Logger(MailSenderService.name);
  private readonly isEnabled: boolean;
  private readonly maxRetries = 0;
  private readonly retryDelayMs = 1000;

  constructor(
    private readonly mailerService: MailerService,
    private readonly configService: ConfigService,
    private readonly templateService: MailTemplateService,
    private readonly i18n: I18nService,
    @Inject('CIRCUIT_BREAKER_MAIL')
    private readonly breaker: CircuitBreaker,
    @Optional()
    @InjectRepository(Tenant)
    private readonly tenantRepository?: Repository<Tenant>,
  ) {
    this.isEnabled = !!this.configService.get('MAIL_USER');
  }

  private async sendEmail(params: {
    to: string;
    subject: string;
    logLabel: string;
    templateName?: string;
    resolvedTemplate?: { template?: string; html?: string };
    context: Record<string, unknown>;
  }): Promise<EmailResult> {
    if (!params.to?.trim()) {
      this.logger.log(`${params.logLabel} skipped: no recipient address`);
      return { success: false, email: '', error: 'no recipient' };
    }

    if (!this.isEnabled) {
      this.logger.log(`[DEV] ${params.logLabel} to ${redactEmail(params.to)}`, params.context);
      return { success: true, email: params.to };
    }

    const mailOptions: ISendMailOptions = {
      to: params.to,
      subject: params.subject,
      context: params.context,
    };

    if (params.templateName) {
      mailOptions.template = params.templateName;
    }

    if (params.resolvedTemplate) {
      Object.assign(mailOptions, params.resolvedTemplate);
    }

    let retried = false;
    const label = `${params.logLabel} to ${params.to}`;

    try {
      await pRetry(() => this.breaker.fire(() => this.mailerService.sendMail(mailOptions)), {
        retries: this.maxRetries,
        factor: 2,
        minTimeout: this.retryDelayMs,
        onFailedAttempt: (error) => {
          retried = true;
          this.logger.warn(
            `${label} failed (attempt ${error.attemptNumber}/${error.attemptNumber + error.retriesLeft}), retrying...`,
          );
        },
      });
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      this.logger.error(`Failed to send ${label} after ${this.maxRetries + 1} attempts`, err);
      throw err;
    }

    this.logger.log(`${label} sent${retried ? ' (after retry)' : ''}`);
    return { success: true, email: params.to, retried };
  }

  async sendBookingConfirmation(data: BookingEmailData, locale = 'en'): Promise<EmailResult> {
    const { currency } = await this.getTenant();
    const templateData = await this.templateService.resolveTemplate('booking-confirmation', 'booking-confirmation', {
      clientName: data.clientName,
    });

    return this.sendEmail({
      to: data.clientEmail,
      subject: this.i18n.translate('email.subjects.bookingConfirmed', {
        lang: locale,
        args: { packageName: data.packageName },
      }),
      logLabel: 'Booking confirmation',
      resolvedTemplate: templateData,
      context: this.templateService.sanitizeContext(
        this.templateService.buildCommonContext({
          clientName: data.clientName,
          eventDate: this.templateService.formatDate(data.eventDate),
          packageName: data.packageName,
          totalPrice: this.templateService.formatCurrency(data.totalPrice, currency),
          bookingId: data.bookingId,
        }),
        locale,
      ),
    });
  }

  async sendTaskAssignment(data: TaskAssignmentEmailData, locale = 'en'): Promise<EmailResult> {
    const { currency } = await this.getTenant();
    return this.sendEmail({
      to: data.employeeEmail,
      subject: this.i18n.translate('email.subjects.taskAssigned', {
        lang: locale,
        args: { processingType: data.processingType },
      }),
      logLabel: 'Task assignment',
      templateName: 'task-assignment',
      context: this.templateService.sanitizeContext(
        this.templateService.buildCommonContext({
          employeeName: data.employeeName,
          processingType: data.processingType,
          clientName: data.clientName,
          eventDate: this.templateService.formatDate(data.eventDate),
          commission: this.templateService.formatCurrency(data.commission, currency),
        }),
        locale,
      ),
    });
  }

  async sendBookingRescheduleNotification(data: BookingRescheduledStaffEmailData, locale = 'en'): Promise<EmailResult> {
    const templateData = await this.templateService.resolveTemplate(
      'booking-rescheduled-staff',
      'booking-rescheduled-staff',
      {
        employeeName: data.employeeName,
      },
    );

    return this.sendEmail({
      to: data.employeeEmail,
      subject: this.i18n.translate('email.subjects.bookingRescheduled', {
        lang: locale,
        args: { bookingId: data.bookingId },
      }),
      logLabel: 'Booking reschedule notification',
      resolvedTemplate: templateData,
      context: this.templateService.sanitizeContext(
        this.templateService.buildCommonContext({
          employeeName: data.employeeName,
          bookingId: data.bookingId,
          eventDate: this.templateService.formatDate(data.eventDate),
          startTime: data.startTime || 'Not specified',
        }),
        locale,
      ),
    });
  }

  async sendPayrollNotification(data: PayrollEmailData, locale = 'en'): Promise<EmailResult> {
    const { currency } = await this.getTenant();
    return this.sendEmail({
      to: data.employeeEmail,
      subject: this.i18n.translate('email.subjects.payrollProcessed', { lang: locale }),
      logLabel: 'Payroll notification',
      templateName: 'payroll-notification',
      context: this.templateService.sanitizeContext(
        this.templateService.buildCommonContext({
          employeeName: data.employeeName,
          baseSalary: this.templateService.formatCurrency(data.baseSalary, currency),
          commission: this.templateService.formatCurrency(data.commission, currency),
          totalPayout: this.templateService.formatCurrency(data.totalPayout, currency),
          payrollDate: this.templateService.formatDate(data.payrollDate),
        }),
        locale,
      ),
    });
  }

  async sendPaymentReceipt(data: PaymentReceiptEmailData, locale = 'en'): Promise<EmailResult> {
    const tenant = await this.getTenant();
    const money = (amount: number) => this.templateService.formatCurrency(amount, tenant.currency);
    const remaining = Math.max(0, MathUtils.subtract(data.totalPrice, data.amountPaid));
    const context = this.templateService.sanitizeContext(
      this.templateService.buildCommonContext({
        clientName: data.clientName,
        bookingId: data.bookingId,
        eventDate: this.templateService.formatDate(data.eventDate),
        paymentMethod: data.paymentMethod,
        reference: data.reference,
        paymentDate: this.templateService.formatDate(data.paidAt ?? new Date()),
        amount: money(data.amount),
        totalPrice: money(data.totalPrice),
        // amountPaid is the running total and already includes this payment.
        previouslyPaid: money(Math.max(0, MathUtils.subtract(data.amountPaid, data.amount))),
        remainingBalance: money(remaining),
        isFullyPaid: remaining === 0,
        tenantName: tenant.name,
      }),
      locale,
    );

    return this.sendEmail({
      to: data.to,
      subject: this.i18n.translate('email.subjects.paymentReceived', { lang: locale }),
      logLabel: 'Payment receipt',
      resolvedTemplate: await this.templateService.resolveTemplate('payment-received', 'payment-received', context),
      context,
    });
  }

  async sendCancellationEmail(data: CancellationEmailData, locale = 'en'): Promise<EmailResult> {
    const tenant = await this.getTenant();
    // amountPaid is what the studio still held on cancelling; refundAmount was paid back before. Zeros are left out.
    const money = (amount: number) =>
      amount > 0 ? this.templateService.formatCurrency(amount, tenant.currency) : null;
    const context = this.templateService.sanitizeContext(
      this.templateService.buildCommonContext({
        clientName: data.clientName,
        bookingId: data.bookingId,
        eventDate: this.templateService.formatDate(data.eventDate),
        cancelledAt: this.templateService.formatDate(data.cancelledAt),
        daysBeforeEvent: data.daysBeforeEvent,
        cancellationReason: data.cancellationReason,
        amountPaid: money(data.amountPaid),
        refundAmount: money(data.refundAmount),
        refundPercentage: data.refundPercentage,
        tenantName: tenant.name,
      }),
      locale,
    );

    return this.sendEmail({
      to: data.to,
      subject: this.i18n.translate('email.subjects.bookingCancelled', { lang: locale }),
      logLabel: 'Booking cancellation',
      resolvedTemplate: await this.templateService.resolveTemplate('booking-cancelled', 'booking-cancelled', context),
      context,
    });
  }

  /** Studio name and currency for the current tenant. */
  private async getTenant(): Promise<{ name: string; currency?: string }> {
    const tenantId = TenantContextService.getTenantId();
    const tenant = tenantId ? await this.tenantRepository?.findOne({ where: { id: tenantId } }) : null;
    return { name: tenant?.name ?? this.templateService.getCompanyName(), currency: tenant?.baseCurrency };
  }

  async sendMagicLink(data: MagicLinkEmailData, locale = 'en'): Promise<EmailResult> {
    const portalUrl = this.configService.get<string>('CLIENT_PORTAL_URL', 'https://portal.example.com');
    const magicLinkUrl = this.buildAuthLink(portalUrl, '/auth/verify', data.token, {
      tenant: data.tenantSlug,
    });

    return this.sendEmail({
      to: data.clientEmail,
      subject: this.i18n.translate('email.subjects.clientPortalLogin', {
        lang: locale,
        args: { companyName: this.templateService.getCompanyName() },
      }),
      logLabel: 'Magic link',
      templateName: 'magic-link',
      context: this.templateService.sanitizeContext(
        this.templateService.buildCommonContext({
          clientName: data.clientName,
          magicLinkUrl,
          expiresInHours: data.expiresInHours,
        }),
        locale,
      ),
    });
  }

  async sendPasswordReset(data: PasswordResetEmailData, locale = 'en'): Promise<EmailResult> {
    const appUrl = this.configService.get<string>('FRONTEND_URL', 'https://app.example.com');
    const resetUrl = this.buildAuthLink(appUrl, '/auth/reset-password', data.token);

    return this.sendEmail({
      to: data.email,
      subject: this.i18n.translate('email.subjects.passwordReset', { lang: locale }),
      logLabel: 'Password reset',
      templateName: 'password-reset',
      context: this.templateService.sanitizeContext(
        this.templateService.buildCommonContext({
          name: data.name,
          resetUrl,
          expiresInHours: data.expiresInHours,
        }),
        locale,
      ),
    });
  }

  async sendEmailVerification(data: EmailVerificationEmailData, locale = 'en'): Promise<EmailResult> {
    const appUrl = this.configService.get<string>('FRONTEND_URL', 'https://app.example.com');
    const verificationUrl = this.buildAuthLink(appUrl, '/auth/verify-email', data.token);

    return this.sendEmail({
      to: data.email,
      subject: this.i18n.translate('email.subjects.emailVerification', { lang: locale }),
      logLabel: 'Email verification',
      templateName: 'email-verification',
      context: this.templateService.sanitizeContext(
        this.templateService.buildCommonContext({
          name: data.name,
          verificationUrl,
        }),
        locale,
      ),
    });
  }

  async sendNewDeviceLogin(data: NewDeviceLoginEmailData, locale = 'en'): Promise<EmailResult> {
    return this.sendEmail({
      to: data.email,
      subject: this.i18n.translate('email.subjects.newDeviceLogin', { lang: locale }),
      logLabel: 'New device login',
      templateName: 'security-alert',
      context: this.templateService.sanitizeContext(
        this.templateService.buildCommonContext({
          title: this.i18n.translate('email.content.newLoginAlert', { lang: locale }),
          name: data.name,
          alertType: this.i18n.translate('email.content.newLoginDesc', { lang: locale }),
          alertDescription: `Device: ${data.device}`,
          ipAddress: data.ipAddress,
          location: data.location || this.i18n.translate('email.content.unknownLocation', { lang: locale }),
          time: data.time.toLocaleString(),
        }),
        locale,
      ),
    });
  }

  async sendSuspiciousActivityAlert(data: SuspiciousActivityEmailData, locale = 'en'): Promise<EmailResult> {
    return this.sendEmail({
      to: data.email,
      subject: this.i18n.translate('email.subjects.suspiciousActivity', { lang: locale }),
      logLabel: 'Suspicious activity alert',
      templateName: 'security-alert',
      context: this.templateService.sanitizeContext(
        this.templateService.buildCommonContext({
          title: this.i18n.translate('email.content.securityAlert', { lang: locale }),
          name: data.name,
          alertType: this.i18n.translate('email.content.suspiciousActivityDesc', {
            lang: locale,
            args: { activityType: data.activityType },
          }),
          alertDescription: data.details,
          ipAddress: data.ipAddress,
          location: data.location || this.i18n.translate('email.content.unknownLocation', { lang: locale }),
          time: data.time.toLocaleString(),
        }),
        locale,
      ),
    });
  }

  private buildAuthLink(baseUrl: string, path: string, token: string, query?: Record<string, string>): string {
    const url = new URL(path, baseUrl);
    for (const [key, value] of Object.entries(query ?? {})) {
      url.searchParams.set(key, value);
    }

    const useLegacyQueryToken = this.configService.get<string>('MAIL_LEGACY_QUERY_TOKENS') === 'true';
    if (useLegacyQueryToken) {
      url.searchParams.set('token', token);
    }

    url.hash = new URLSearchParams({ token }).toString();
    return url.toString();
  }
}
