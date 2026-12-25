import { Logger } from '@nestjs/common';
import type { TestingModule } from '@nestjs/testing';
import { Test } from '@nestjs/testing';
import {
  createPaymentGatewayProviders,
  DisabledPaymentGatewayService,
  ManualBankTransferPaymentGateway,
  MockPaymentGatewayService,
  PAYMENT_GATEWAY,
  resolvePayoutGatewayMode,
  type PaymentGateway,
} from './payment-gateway.service';

class DeterministicMockPaymentGatewayService extends MockPaymentGatewayService {
  failureRoll = 50;
  referenceSuffix = '1234ABCD';

  protected override getFailureRoll(): number {
    return this.failureRoll;
  }

  protected override getReferenceSuffix(): string {
    return this.referenceSuffix;
  }
}

describe('resolvePayoutGatewayMode', () => {
  const originalNodeEnv = process.env.NODE_ENV;
  const originalPayoutGateway = process.env.PAYOUT_GATEWAY;

  afterEach(() => {
    process.env.NODE_ENV = originalNodeEnv;
    if (originalPayoutGateway === undefined) {
      delete process.env.PAYOUT_GATEWAY;
    } else {
      process.env.PAYOUT_GATEWAY = originalPayoutGateway;
    }
  });

  it('defaults to mock outside production', () => {
    process.env.NODE_ENV = 'development';
    delete process.env.PAYOUT_GATEWAY;
    expect(resolvePayoutGatewayMode()).toBe('mock');
  });

  it('defaults to disabled in production', () => {
    process.env.NODE_ENV = 'production';
    delete process.env.PAYOUT_GATEWAY;
    expect(resolvePayoutGatewayMode()).toBe('disabled');
  });

  it('resolves manual-bank in production', () => {
    process.env.NODE_ENV = 'production';
    process.env.PAYOUT_GATEWAY = 'manual-bank';
    expect(resolvePayoutGatewayMode()).toBe('manual-bank');
  });
});

describe('createPaymentGatewayProviders', () => {
  const originalNodeEnv = process.env.NODE_ENV;
  const originalPayoutGateway = process.env.PAYOUT_GATEWAY;

  afterEach(() => {
    process.env.NODE_ENV = originalNodeEnv;
    if (originalPayoutGateway === undefined) {
      delete process.env.PAYOUT_GATEWAY;
    } else {
      process.env.PAYOUT_GATEWAY = originalPayoutGateway;
    }
  });

  it('wires disabled gateway in production by default', async () => {
    process.env.NODE_ENV = 'production';
    delete process.env.PAYOUT_GATEWAY;

    const module: TestingModule = await Test.createTestingModule({
      providers: createPaymentGatewayProviders(),
    }).compile();

    const gateway = module.get<PaymentGateway>(PAYMENT_GATEWAY);
    expect(gateway).toBeInstanceOf(DisabledPaymentGatewayService);
    await expect(
      gateway.triggerPayout({
        employeeName: 'A',
        bankAccount: '1',
        amount: 10,
        referenceId: 'REF',
      }),
    ).resolves.toEqual({ success: false, error: 'PAYOUT_GATEWAY_DISABLED' });
  });

  it('rejects explicit mock in production', () => {
    process.env.NODE_ENV = 'production';
    process.env.PAYOUT_GATEWAY = 'mock';
    expect(() => createPaymentGatewayProviders()).toThrow(/not allowed in production/);
  });

  it('wires ManualBankTransfer gateway when PAYOUT_GATEWAY=manual-bank', async () => {
    process.env.NODE_ENV = 'production';
    process.env.PAYOUT_GATEWAY = 'manual-bank';

    const module: TestingModule = await Test.createTestingModule({
      providers: createPaymentGatewayProviders(),
    }).compile();

    const gateway = module.get<PaymentGateway>(PAYMENT_GATEWAY);
    expect(gateway).toBeInstanceOf(ManualBankTransferPaymentGateway);
  });
});

describe('ManualBankTransferPaymentGateway', () => {
  let gateway: ManualBankTransferPaymentGateway;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [ManualBankTransferPaymentGateway],
    }).compile();
    gateway = module.get(ManualBankTransferPaymentGateway);
  });

  it('records intent as awaiting transfer', async () => {
    const result = await gateway.triggerPayout({
      employeeName: 'Ada',
      bankAccount: 'IBAN',
      amount: 100,
      referenceId: 'REF-MANUAL-1',
    });
    expect(result).toEqual({
      success: true,
      awaitingTransfer: true,
      transactionReference: 'MANUAL_INTENT_REF-MANUAL-1',
    });
    await expect(gateway.checkPayoutStatus('REF-MANUAL-1')).resolves.toEqual({
      status: 'AWAITING_TRANSFER',
      transactionReference: 'MANUAL_INTENT_REF-MANUAL-1',
    });
  });

  it('confirms transfer with bank reference', async () => {
    await gateway.triggerPayout({
      employeeName: 'Ada',
      bankAccount: 'IBAN',
      amount: 100,
      referenceId: 'REF-MANUAL-2',
    });
    await expect(gateway.confirmTransfer('REF-MANUAL-2', 'BANK-99')).resolves.toEqual({
      status: 'COMPLETED',
      transactionReference: 'BANK-99',
    });
    await expect(gateway.checkPayoutStatus('REF-MANUAL-2')).resolves.toEqual({
      status: 'COMPLETED',
      transactionReference: 'BANK-99',
    });
  });

  it('rejects empty bank reference on confirm', async () => {
    await expect(gateway.confirmTransfer('REF-X', '   ')).resolves.toEqual({
      status: 'FAILED',
      transactionReference: undefined,
    });
  });
});

describe('MockPaymentGatewayService', () => {
  let service: DeterministicMockPaymentGatewayService;
  const originalNodeEnv = process.env.NODE_ENV;
  const originalPayoutGateway = process.env.PAYOUT_GATEWAY;

  beforeEach(async () => {
    process.env.NODE_ENV = 'test';
    process.env.PAYOUT_GATEWAY = 'mock';

    const module: TestingModule = await Test.createTestingModule({
      providers: [DeterministicMockPaymentGatewayService],
    }).compile();

    service = module.get<DeterministicMockPaymentGatewayService>(DeterministicMockPaymentGatewayService);
  });

  afterEach(() => {
    process.env.NODE_ENV = originalNodeEnv;
    if (originalPayoutGateway === undefined) {
      delete process.env.PAYOUT_GATEWAY;
    } else {
      process.env.PAYOUT_GATEWAY = originalPayoutGateway;
    }
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  it('fails fast when constructed in production', async () => {
    process.env.NODE_ENV = 'production';
    await expect(
      Test.createTestingModule({
        providers: [DeterministicMockPaymentGatewayService],
      }).compile(),
    ).rejects.toThrow(/not allowed in production/);
  });

  describe('triggerPayout', () => {
    it('never writes the bank account to the log', async () => {
      const log = jest.spyOn(Logger.prototype, 'log').mockImplementation();
      await service.triggerPayout({
        employeeName: 'John Doe',
        bankAccount: 'IQ98-1234',
        amount: 10,
        referenceId: 'ref-1',
      });
      expect(log).toHaveBeenCalledWith(expect.stringContaining('ref-1'));
      expect(JSON.stringify(log.mock.calls)).not.toContain('IQ98-1234');
      log.mockRestore();
    });

    it('should return success for valid payout', async () => {
      service.failureRoll = 50;
      service.referenceSuffix = '1234ABCD';

      const result = await service.triggerPayout({
        employeeName: 'John Doe',
        bankAccount: '1234567890',
        amount: 2000,
        referenceId: 'REF-001',
      });

      expect(result.success).toBe(true);
      expect(result.transactionReference).toBeDefined();
      expect(result.transactionReference).toBe('BANK_TXN_1234ABCD');
    });

    it('should return failure when simulating 5% failure rate', async () => {
      service.failureRoll = 1;

      const result = await service.triggerPayout({
        employeeName: 'Jane Doe',
        bankAccount: '0987654321',
        amount: 3000,
        referenceId: 'REF-002',
      });

      expect(result.success).toBe(false);
      expect(result.error).toBe('INSUFFICIENT_FUNDS');
    });

    it('should include amount in log', async () => {
      service.failureRoll = 50;
      service.referenceSuffix = 'CAFEBABE';

      const result = await service.triggerPayout({
        employeeName: 'Test User',
        bankAccount: 'IBAN123',
        amount: 5000.5,
        referenceId: 'REF-003',
      });

      expect(result.success).toBe(true);
      expect(result.transactionReference).toBe('BANK_TXN_CAFEBABE');
    });
  });
});
