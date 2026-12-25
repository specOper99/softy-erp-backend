import type { TestingModule } from '@nestjs/testing';
import { Test } from '@nestjs/testing';
import { MailService } from './mail.service';
import type {
  BookingEmailData,
  CancellationEmailData,
  PaymentReceiptEmailData,
  PayrollEmailData,
  TaskAssignmentEmailData,
} from './mail.types';
import { MailQueueService } from './mail-queue.service';
import { MailSenderService } from './mail-sender.service';

describe('MailService', () => {
  let service: MailService;
  let queueService: jest.Mocked<MailQueueService>;
  let senderService: jest.Mocked<MailSenderService>;

  const mockQueueService = {
    queueBookingConfirmation: jest.fn(),
    queueTaskAssignment: jest.fn(),
    queuePayrollNotification: jest.fn(),
    queuePasswordReset: jest.fn(),
    queueEmailVerification: jest.fn(),
    queueNewDeviceLogin: jest.fn(),
    queueSuspiciousActivity: jest.fn(),
  };

  const mockSenderService = {
    sendBookingConfirmation: jest.fn(),
    sendCancellationEmail: jest.fn(),
    sendPaymentReceipt: jest.fn(),
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        MailService,
        {
          provide: MailQueueService,
          useValue: mockQueueService,
        },
        {
          provide: MailSenderService,
          useValue: mockSenderService,
        },
      ],
    }).compile();

    service = module.get<MailService>(MailService);
    queueService = module.get(MailQueueService);
    senderService = module.get(MailSenderService);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('queueBookingConfirmation', () => {
    it('should delegate to queueService', async () => {
      const data = { clientEmail: 'test@example.com' } as unknown as BookingEmailData;
      await service.queueBookingConfirmation(data);
      expect(queueService.queueBookingConfirmation).toHaveBeenCalledWith(data);
    });
  });

  describe('queueTaskAssignment', () => {
    it('should delegate to queueService', async () => {
      const data = { employeeEmail: 'test@example.com' } as unknown as TaskAssignmentEmailData;
      await service.queueTaskAssignment(data);
      expect(queueService.queueTaskAssignment).toHaveBeenCalledWith(data);
    });
  });

  describe('queuePayrollNotification', () => {
    it('should delegate to queueService', async () => {
      const data = { employeeEmail: 'test@example.com' } as unknown as PayrollEmailData;
      await service.queuePayrollNotification(data);
      expect(queueService.queuePayrollNotification).toHaveBeenCalledWith(data);
    });
  });

  describe('sendBookingConfirmation', () => {
    it('should delegate to senderService', async () => {
      const data = { clientEmail: 'test@example.com' } as unknown as BookingEmailData;
      await service.sendBookingConfirmation(data);
      expect(senderService.sendBookingConfirmation).toHaveBeenCalledWith(data, 'en');
    });
  });

  it('sends cancellations and receipts directly instead of queueing them again', async () => {
    const cancellation = { to: 'test@example.com' } as unknown as CancellationEmailData;
    const receipt = { to: 'test@example.com' } as unknown as PaymentReceiptEmailData;

    await service.sendCancellationEmail(cancellation);
    await service.sendPaymentReceipt(receipt);

    expect(senderService.sendCancellationEmail).toHaveBeenCalledWith(cancellation, 'en');
    expect(senderService.sendPaymentReceipt).toHaveBeenCalledWith(receipt, 'en');
  });
});
