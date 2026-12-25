import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger, Optional } from '@nestjs/common';
import { Queue } from 'bullmq';
import { createHash } from 'node:crypto';
import { TenantContextService } from '../../../common/services/tenant-context.service';
import {
  BookingConfirmationJobData,
  BookingEmailData,
  EMAIL_QUEUE,
  EmailJobData,
  EmailVerificationEmailData,
  NewDeviceLoginEmailData,
  NewDeviceLoginJobData,
  PasswordResetEmailData,
  PayrollEmailData,
  PayrollJobData,
  SuspiciousActivityEmailData,
  SuspiciousActivityJobData,
  TaskAssignmentEmailData,
  TaskAssignmentJobData,
} from './mail.types';
import { MailSenderService } from './mail-sender.service';

@Injectable()
export class MailQueueService {
  private readonly logger = new Logger(MailQueueService.name);

  constructor(
    @Optional()
    @InjectQueue(EMAIL_QUEUE)
    private readonly emailQueue?: Queue<EmailJobData>,
    @Optional()
    private readonly senderService?: MailSenderService,
  ) {}

  private readonly defaultJobOptions = {
    attempts: 3,
    backoff: { type: 'exponential' as const, delay: 2000 },
    // Payloads hold reset / verification tokens: do not leave them in Redis.
    removeOnComplete: true,
    removeOnFail: { age: 24 * 60 * 60, count: 100 },
  };

  async queueBookingConfirmation(data: BookingEmailData): Promise<void> {
    // Tenant ID must come from the booking/caller's context
    const tenantId = TenantContextService.getTenantIdOrThrow();
    const jobData: BookingConfirmationJobData = {
      tenantId,
      clientName: data.clientName,
      clientEmail: data.clientEmail,
      eventDate: data.eventDate.toISOString(),
      packageName: data.packageName,
      totalPrice: data.totalPrice,
      bookingId: data.bookingId,
    };

    if (!this.emailQueue) {
      this.logger.warn('Email queue not available, sending directly');
      if (this.senderService) {
        await this.senderService.sendBookingConfirmation(data);
      }
      return;
    }

    await this.emailQueue.add(
      'booking-confirmation',
      { type: 'booking-confirmation', data: jobData },
      this.defaultJobOptions,
    );
    this.logger.log(`Queued booking confirmation email [booking:${data.bookingId}]`);
  }

  async queueTaskAssignment(data: TaskAssignmentEmailData): Promise<void> {
    const tenantId = TenantContextService.getTenantIdOrThrow();
    const jobData: TaskAssignmentJobData = {
      tenantId,
      employeeName: data.employeeName,
      employeeEmail: data.employeeEmail,
      processingType: data.processingType,
      clientName: data.clientName,
      eventDate: data.eventDate.toISOString(),
      commission: data.commission,
    };

    if (!this.emailQueue) {
      this.logger.warn('Email queue not available, sending directly');
      if (this.senderService) {
        await this.senderService.sendTaskAssignment(data);
      }
      return;
    }

    await this.emailQueue.add('task-assignment', { type: 'task-assignment', data: jobData }, this.defaultJobOptions);
    this.logger.log(`Queued task assignment email [user:${this.hashId(data.employeeEmail)}]`);
  }

  async queuePayrollNotification(data: PayrollEmailData): Promise<void> {
    const tenantId = TenantContextService.getTenantIdOrThrow();
    const jobData: PayrollJobData = {
      tenantId,
      employeeName: data.employeeName,
      employeeEmail: data.employeeEmail,
      baseSalary: data.baseSalary,
      commission: data.commission,
      totalPayout: data.totalPayout,
      payrollDate: data.payrollDate.toISOString(),
    };

    if (!this.emailQueue) {
      this.logger.warn('Email queue not available, sending directly');
      if (this.senderService) {
        await this.senderService.sendPayrollNotification(data);
      }
      return;
    }

    await this.emailQueue.add('payroll', { type: 'payroll', data: jobData }, this.defaultJobOptions);
    this.logger.log(`Queued payroll notification email [user:${this.hashId(data.employeeEmail)}]`);
  }

  async queuePasswordReset(data: PasswordResetEmailData): Promise<void> {
    if (!this.emailQueue) {
      this.logger.warn('Email queue not available, sending directly');
      if (this.senderService) {
        await this.senderService.sendPasswordReset(data);
      }
      return;
    }

    await this.emailQueue.add(
      'password-reset',
      {
        type: 'password-reset',
        data: { ...data, tenantId: TenantContextService.getTenantIdOrThrow() },
      },
      this.defaultJobOptions,
    );
    this.logger.log(`Queued password reset email [user:${this.hashId(data.email)}]`);
  }

  async queueEmailVerification(data: EmailVerificationEmailData): Promise<void> {
    if (!this.emailQueue) {
      this.logger.warn('Email queue not available, sending directly');
      if (this.senderService) {
        await this.senderService.sendEmailVerification(data);
      }
      return;
    }

    await this.emailQueue.add(
      'email-verification',
      {
        type: 'email-verification',
        data: { ...data, tenantId: TenantContextService.getTenantIdOrThrow() },
      },
      this.defaultJobOptions,
    );
    this.logger.log(`Queued email verification email [user:${this.hashId(data.email)}]`);
  }

  async queueNewDeviceLogin(data: NewDeviceLoginEmailData): Promise<void> {
    const tenantId = TenantContextService.getTenantIdOrThrow();
    const jobData: NewDeviceLoginJobData = {
      tenantId,
      email: data.email,
      name: data.name,
      device: data.device,
      ipAddress: data.ipAddress,
      time: data.time.toISOString(),
      location: data.location,
    };

    if (!this.emailQueue) {
      this.logger.warn('Email queue not available, sending directly');
      if (this.senderService) {
        await this.senderService.sendNewDeviceLogin(data);
      }
      return;
    }

    await this.emailQueue.add('new-device-login', { type: 'new-device-login', data: jobData }, this.defaultJobOptions);
    this.logger.log(`Queued new device login alert [user:${this.hashId(data.email)}]`);
  }

  async queueSuspiciousActivity(data: SuspiciousActivityEmailData): Promise<void> {
    const tenantId = TenantContextService.getTenantIdOrThrow();
    const jobData: SuspiciousActivityJobData = {
      tenantId,
      email: data.email,
      name: data.name,
      activityType: data.activityType,
      details: data.details,
      ipAddress: data.ipAddress,
      time: data.time.toISOString(),
      location: data.location,
    };

    if (!this.emailQueue) {
      this.logger.warn('Email queue not available, sending directly');
      if (this.senderService) {
        await this.senderService.sendSuspiciousActivityAlert(data);
      }
      return;
    }

    await this.emailQueue.add(
      'suspicious-activity',
      { type: 'suspicious-activity', data: jobData },
      this.defaultJobOptions,
    );
    this.logger.log(`Queued suspicious activity alert [user:${this.hashId(data.email)}]`);
  }

  /** Produce a short stable pseudonymous identifier — never log raw PII. */
  private hashId(value: string | undefined): string {
    if (!value) return '[unknown]';
    return createHash('sha256').update(value).digest('hex').slice(0, 8);
  }
}
