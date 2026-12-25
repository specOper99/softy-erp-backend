import { Test, type TestingModule } from '@nestjs/testing';
import { getQueueToken } from '@nestjs/bullmq';
import { EncryptionService } from '../../../common/services/encryption.service';
import { MetricsFactory } from '../../../common/services/metrics.factory';
import { TenantContextService } from '../../../common/services/tenant-context.service';
import { Webhook } from '../domain/entities/webhook.entity';
import { DeliveryStatus, WebhookDelivery } from '../domain/entities/webhook-delivery.entity';
import { WebhookDeliveryRepository } from '../infrastructure/webhook-delivery.repository';
import { WebhookRepository } from '../infrastructure/webhook.repository';
import { WebhookService } from './webhooks.service';
import { WEBHOOK_QUEUE, type WebhookEvent } from './webhooks.types';
import * as https from 'node:https';
import { EventEmitter } from 'node:events';
import { Webhook as StandardWebhook } from 'standardwebhooks';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { lookup } from 'node:dns/promises';

jest.mock('node:https');
jest.mock('node:dns/promises', () => ({
  lookup: jest.fn(() => Promise.resolve([{ address: '1.1.1.1', family: 4 }])),
}));

class MockIncomingMessage extends EventEmitter {
  constructor(
    readonly statusCode: number,
    readonly statusMessage: string,
  ) {
    super();
  }
  resume(): void {}
}

class MockClientRequest extends EventEmitter {
  setTimeout(_timeout: number, _callback?: () => void): this {
    return this;
  }
  destroy(error?: Error): this {
    if (error) {
      setImmediate(() => this.emit('error', error));
    }
    setImmediate(() => this.emit('close'));
    return this;
  }
  write(_chunk: string): boolean {
    return true;
  }
  end(_chunk?: string): this {
    return this;
  }
}

describe('WebhookService Unit Tests', () => {
  let service: WebhookService;
  let webhookRepository: jest.Mocked<WebhookRepository>;
  let webhookDeliveryRepository: jest.Mocked<WebhookDeliveryRepository>;
  let encryptionService: jest.Mocked<EncryptionService>;
  let metricsFactory: jest.Mocked<MetricsFactory>;
  let counterIncSpy: jest.Mock;
  const tenantId = '00000000-0000-0000-0000-000000000000';

  beforeEach(async () => {
    counterIncSpy = jest.fn();
    const mockCounter = {
      inc: counterIncSpy,
    };

    webhookRepository = {
      create: jest.fn((dto) => dto as any),
      save: jest.fn((entity) => Promise.resolve({ id: 'wh-1', tenantId, ...entity })),
      findOne: jest.fn(),
      find: jest.fn(),
      remove: jest.fn((entity) => Promise.resolve(entity)),
      createQueryBuilder: jest.fn(),
    } as any;

    webhookDeliveryRepository = {
      create: jest.fn((dto) => {
        const delivery = new WebhookDelivery();
        // The database fills attemptNumber when the row is saved.
        Object.assign(delivery, { attemptNumber: 1 }, dto);
        delivery.id = '11111111-1111-1111-1111-111111111111';
        return delivery;
      }),
      save: jest.fn((entity) => Promise.resolve(entity)),
      find: jest.fn(),
      findOne: jest.fn(),
    } as any;

    encryptionService = {
      encrypt: jest.fn((val) => `enc_${val}`),
      decrypt: jest.fn((val) => val.replace('enc_', '')),
      isEncrypted: jest.fn((val) => val.startsWith('enc_')),
    } as any;

    metricsFactory = {
      getOrCreateCounter: jest.fn(() => mockCounter),
    } as any;

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        WebhookService,
        { provide: WebhookRepository, useValue: webhookRepository },
        { provide: WebhookDeliveryRepository, useValue: webhookDeliveryRepository },
        { provide: EncryptionService, useValue: encryptionService },
        { provide: MetricsFactory, useValue: metricsFactory },
        { provide: getQueueToken(WEBHOOK_QUEUE), useValue: null },
      ],
    }).compile();

    service = module.get<WebhookService>(WebhookService);

    jest.spyOn(TenantContextService, 'getTenantId').mockReturnValue(tenantId);
    jest.spyOn(TenantContextService, 'getTenantIdOrThrow').mockReturnValue(tenantId);
    (lookup as jest.Mock).mockClear().mockResolvedValue([{ address: '1.1.1.1', family: 4 }]);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('registerWebhook', () => {
    it('should validate protocol and block non-https URLs', async () => {
      await expect(
        service.registerWebhook({
          url: 'http://example.com/webhook',
          secret: 'super-secret-key-32-chars-long-length',
          events: ['*'],
        }),
      ).rejects.toThrow(BadRequestException);
    });

    it('should reject short secrets', async () => {
      await expect(
        service.registerWebhook({
          url: 'https://example.com/webhook',
          secret: 'short',
          events: ['*'],
        }),
      ).rejects.toMatchObject({ status: 400, response: { code: 'webhooks.secret_length' } });
    });

    it('should successfully register a valid webhook', async () => {
      const dto = {
        url: 'https://example.com/webhook',
        secret: 'super-secret-key-32-chars-long-length',
        events: ['*'],
      };

      await service.registerWebhook(dto);

      expect(webhookRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          url: dto.url,
          secret: 'enc_super-secret-key-32-chars-long-length',
          events: dto.events,
        }),
      );
      expect(webhookRepository.save).toHaveBeenCalled();
    });

    it('should prevent SSRF by blocking private IPs', async () => {
      (lookup as jest.Mock).mockResolvedValueOnce([{ address: '127.0.0.1', family: 4 }]);
      await expect(
        service.registerWebhook({
          url: 'https://localhost-mock.com/webhook',
          secret: 'super-secret-key-32-chars-long-length',
          events: ['*'],
        }),
      ).rejects.toThrow(BadRequestException);
    });
  });

  describe('Webhook Delivery Headers', () => {
    it('should send standard, legacy, and deprecation warning headers', async () => {
      const webhook = new Webhook();
      webhook.id = '22222222-2222-2222-2222-222222222222';
      webhook.url = 'https://webhook.site/target';
      webhook.secret = 'enc_super-secret-key-32-chars-long-length';
      webhook.tenantId = tenantId;
      webhook.events = ['booking.created'];
      webhook.resolvedIps = ['1.1.1.1'];

      const event: WebhookEvent = {
        type: 'booking.created',
        tenantId,
        payload: { id: 'booking-1' },
        timestamp: new Date().toISOString(),
      };

      // Mock DB load
      webhookRepository.findOne.mockResolvedValue(webhook);

      // Mock Http Request
      const httpsRequestOutcomes: any[] = [{ statusCode: 200, statusMessage: 'OK' }];
      let capturedHeaders: Record<string, string> = {};

      const mockRequest = (options: any, callback: any) => {
        capturedHeaders = options.headers;
        const req = new MockClientRequest();
        req.end = function () {
          const outcome = httpsRequestOutcomes.shift() || { statusCode: 200, statusMessage: 'OK' };
          const res = new MockIncomingMessage(outcome.statusCode, outcome.statusMessage);
          callback(res);
          setImmediate(() => {
            res.emit('end');
            this.emit('close');
          });
          return this;
        };
        return req as any;
      };

      jest.spyOn(https, 'request').mockImplementation(mockRequest as any);

      // Trigger Delivery
      await service.deliverWebhook(webhook, event);

      // Assert legacy headers exist
      expect(capturedHeaders['X-Webhook-Signature']).toBeDefined();
      expect(capturedHeaders['X-Webhook-Timestamp']).toBeDefined();
      expect(capturedHeaders['X-Webhook-Event']).toBe('booking.created');

      // Assert metric counter incremented
      expect(counterIncSpy).toHaveBeenCalledWith({
        tenant_id: tenantId,
        event_type: 'booking.created',
      });

      // Assert deprecation warning header exists with target date 2026-07-03
      expect(capturedHeaders['Webhook-Signature-Deprecation']).toBe('2026-07-03');

      // Assert standard webhooks headers exist
      expect(capturedHeaders['webhook-id']).toBe('11111111-1111-1111-1111-111111111111');
      expect(capturedHeaders['webhook-timestamp']).toBeDefined();
      expect(capturedHeaders['webhook-signature']).toBeDefined();

      // Verify the signature with StandardWebhooks library using a raw secret
      const stdWh = new StandardWebhook('super-secret-key-32-chars-long-length', { format: 'raw' });
      const payloadString = JSON.stringify(event);

      const verifyHeaders = {
        'webhook-id': capturedHeaders['webhook-id']!,
        'webhook-timestamp': capturedHeaders['webhook-timestamp']!,
        'webhook-signature': capturedHeaders['webhook-signature']!,
      };

      // Verify signature parses and validates payload correctly
      const verifiedPayload = stdWh.verify(payloadString, verifyHeaders);
      expect(verifiedPayload).toEqual(event);
    });
  });

  describe('emit', () => {
    const event: WebhookEvent = {
      type: 'booking.created',
      tenantId,
      payload: { id: 'booking-1' },
      timestamp: new Date().toISOString(),
    };

    it('rejects events without tenantId', async () => {
      await expect(service.emit({ ...event, tenantId: '' })).rejects.toThrow(BadRequestException);
    });

    it('queues delivery when a webhook queue is configured', async () => {
      const queueAdd = jest.fn().mockResolvedValue(undefined);
      const qb = {
        andWhere: jest.fn().mockReturnThis(),
        getMany: jest.fn().mockResolvedValue([
          {
            id: 'wh-1',
            tenantId,
            url: 'https://example.com/hook',
            secret: 'enc_secret',
            events: ['booking.created'],
          },
        ]),
      };
      webhookRepository.createQueryBuilder.mockReturnValue(qb as any);

      const queuedModule: TestingModule = await Test.createTestingModule({
        providers: [
          WebhookService,
          { provide: WebhookRepository, useValue: webhookRepository },
          { provide: WebhookDeliveryRepository, useValue: webhookDeliveryRepository },
          { provide: EncryptionService, useValue: encryptionService },
          { provide: MetricsFactory, useValue: metricsFactory },
          { provide: getQueueToken(WEBHOOK_QUEUE), useValue: { add: queueAdd } },
        ],
      }).compile();

      const queuedService = queuedModule.get(WebhookService);
      jest.spyOn(TenantContextService, 'run').mockImplementation(async (_tenantId, callback) => callback());

      await queuedService.emit(event);

      expect(queueAdd).toHaveBeenCalledWith(
        `booking.created-wh-1`,
        expect.objectContaining({ event }),
        expect.objectContaining({ attempts: 5 }),
      );
    });

    it('skips webhooks that do not subscribe to the event', async () => {
      const deliverSpy = jest.spyOn(service, 'deliverWebhook').mockResolvedValue(undefined);
      const qb = {
        andWhere: jest.fn().mockReturnThis(),
        getMany: jest.fn().mockResolvedValue([
          {
            id: 'wh-1',
            tenantId,
            url: 'https://example.com/hook',
            secret: 'enc_secret',
            events: ['invoice.paid'],
          },
        ]),
      };
      webhookRepository.createQueryBuilder.mockReturnValue(qb as any);
      jest.spyOn(TenantContextService, 'run').mockImplementation(async (_tenantId, callback) => callback());

      await service.emit(event);

      expect(deliverSpy).not.toHaveBeenCalled();
    });
  });

  describe('deliverWebhook error paths', () => {
    const event: WebhookEvent = {
      type: 'booking.created',
      tenantId,
      payload: { id: 'booking-1' },
      timestamp: new Date().toISOString(),
    };

    it('throws NotFound when webhook record is missing', async () => {
      webhookRepository.findOne.mockResolvedValue(null);

      await expect(
        service.deliverWebhook({ id: 'missing', tenantId, url: 'https://example.com/hook' } as Webhook, event),
      ).rejects.toThrow(NotFoundException);
    });

    const registeredWebhook = () => {
      const webhook = new Webhook();
      Object.assign(webhook, {
        id: 'wh-1',
        tenantId,
        url: 'https://example.com/hook',
        secret: 'enc_super-secret-key-32-chars-long-length',
        resolvedIps: ['1.1.1.1'],
      });
      webhookRepository.findOne.mockResolvedValue(webhook);
      return webhook;
    };
    const respondWith = (respond: (res: MockIncomingMessage) => void) => {
      const connectedTo: string[] = [];
      jest.spyOn(https, 'request').mockImplementation(((
        options: https.RequestOptions,
        callback: (res: MockIncomingMessage) => void,
      ) => {
        connectedTo.push(String(options.hostname));
        const req = new MockClientRequest();
        req.end = function () {
          const res = new MockIncomingMessage(200, 'OK');
          callback(res);
          setImmediate(() => respond(res));
          return this;
        };
        return req as any;
      }) as typeof https.request);
      return connectedTo;
    };

    it('keeps delivering after the receiver moves to other public addresses', async () => {
      const connectedTo = respondWith((res) => res.emit('end'));
      (lookup as jest.Mock).mockResolvedValue([{ address: '8.8.4.4', family: 4 }]);

      await service.deliverWebhook(registeredWebhook(), event);

      expect(connectedTo).toEqual(['8.8.4.4']);
      expect(webhookDeliveryRepository.save).toHaveBeenLastCalledWith(
        expect.objectContaining({ status: DeliveryStatus.SUCCESS }),
      );
    });

    it.each(['10.0.0.5', '127.0.0.1', '::', '::1', '64:ff9b::a00:5', '64:ff9b:1::a00:5', '::ffff:10.0.0.5'])(
      'never connects when the name now points to %s, and records the failure',
      async (address) => {
        const connectedTo = respondWith((res) => res.emit('end'));
        (lookup as jest.Mock).mockResolvedValue([{ address: '8.8.4.4' }, { address }]);

        await expect(service.deliverWebhook(registeredWebhook(), event)).rejects.toThrow('webhooks.private_ip_denied');

        expect(connectedTo).toEqual([]);
        expect(webhookDeliveryRepository.save).toHaveBeenLastCalledWith(
          expect.objectContaining({ status: DeliveryStatus.FAILED, errorMessage: 'webhooks.private_ip_denied' }),
        );
      },
    );

    it('records a failed DNS lookup instead of leaving the delivery pending', async () => {
      (lookup as jest.Mock).mockRejectedValue(new Error('ENOTFOUND'));
      await expect(service.deliverWebhook(registeredWebhook(), event)).rejects.toThrow('webhooks.dns_lookup_failed');
      expect(webhookDeliveryRepository.save).toHaveBeenLastCalledWith(
        expect.objectContaining({ status: DeliveryStatus.FAILED, errorMessage: 'webhooks.dns_lookup_failed' }),
      );
    });

    it('stops reading an oversized response', async () => {
      const destroy = jest.fn();
      respondWith((res) => {
        Object.assign(res, { destroy });
        res.emit('data', Buffer.alloc(6000, 'a'));
        res.emit('data', Buffer.alloc(6000, 'b'));
      });

      await service.deliverWebhook(registeredWebhook(), event);

      expect(destroy).toHaveBeenCalledTimes(1);
      const saved = webhookDeliveryRepository.save.mock.lastCall![0] as WebhookDelivery;
      expect(saved.responseBody).toHaveLength(10_000);
    });

    it('fails the delivery when the connection drops in the middle of the response', async () => {
      respondWith((res) => res.emit('error', new Error('aborted')));
      await expect(service.deliverWebhook(registeredWebhook(), event)).rejects.toThrow('aborted');
      expect(webhookDeliveryRepository.save).toHaveBeenLastCalledWith(
        expect.objectContaining({ status: DeliveryStatus.FAILED }),
      );
    });

    it('records failure for non-2xx responses', async () => {
      const webhook = new Webhook();
      webhook.id = 'wh-1';
      webhook.tenantId = tenantId;
      webhook.url = 'https://example.com/hook';
      webhook.secret = 'enc_super-secret-key-32-chars-long-length';
      webhook.resolvedIps = ['1.1.1.1'];
      webhookRepository.findOne.mockResolvedValue(webhook);

      jest.spyOn(https, 'request').mockImplementation(((
        _options: unknown,
        callback: (res: MockIncomingMessage) => void,
      ) => {
        const req = new MockClientRequest();
        req.end = function () {
          const res = new MockIncomingMessage(500, 'Internal Server Error');
          callback(res);
          setImmediate(() => {
            res.emit('end');
            this.emit('close');
          });
          return this;
        };
        return req as any;
      }) as typeof https.request);

      await expect(service.deliverWebhook(webhook, event)).rejects.toThrow('HTTP 500');

      expect(webhookDeliveryRepository.save).toHaveBeenCalledWith(
        expect.objectContaining({
          errorMessage: expect.stringContaining('HTTP 500'),
        }),
      );
    });
  });

  describe('CRUD management', () => {
    it('lists webhooks for tenant', async () => {
      webhookRepository.find.mockResolvedValue([]);
      await service.listWebhooks();
      expect(webhookRepository.find).toHaveBeenCalled();
    });

    it('rotates secret and returns plaintext once', async () => {
      const webhook = new Webhook();
      webhook.id = 'wh-rotate';
      webhook.tenantId = tenantId;
      webhook.secret = 'enc_old';
      webhookRepository.findOne.mockResolvedValue(webhook);
      const result = await service.rotateSecret('wh-rotate');
      expect(result.secret.length).toBeGreaterThanOrEqual(32);
      expect(encryptionService.encrypt).toHaveBeenCalled();
      expect(result.webhook.secret).toMatch(/^enc_/);
    });

    it('lets an abandoned pending delivery be replayed, but not one that may still be running', async () => {
      const webhook = new Webhook();
      Object.assign(webhook, { id: 'wh-1', tenantId, url: 'https://example.com/hook', secret: 'enc_secret' });
      webhookRepository.findOne.mockResolvedValue(webhook);
      (lookup as jest.Mock).mockRejectedValue(new Error('ENOTFOUND'));
      const pendingSince = (minutes: number) => {
        const delivery = new WebhookDelivery();
        Object.assign(delivery, {
          status: DeliveryStatus.PENDING,
          updatedAt: new Date(Date.now() - minutes * 60_000),
          requestBody: { type: 'booking.created', tenantId },
        });
        webhookDeliveryRepository.findOne.mockResolvedValue(delivery);
      };

      pendingSince(1);
      await expect(service.replayDelivery('del-2')).rejects.toThrow('webhooks.delivery_not_replayable');
      pendingSince(60);
      await expect(service.replayDelivery('del-2')).rejects.toThrow('webhooks.dns_lookup_failed');
    });

    it('rejects replay for successful deliveries', async () => {
      const delivery = new WebhookDelivery();
      delivery.id = 'del-1';
      delivery.status = 'SUCCESS' as any;
      webhookDeliveryRepository.findOne.mockResolvedValue(delivery);
      await expect(service.replayDelivery('del-1')).rejects.toThrow(BadRequestException);
    });

    it('deletes webhook after lookup', async () => {
      const webhook = new Webhook();
      webhook.id = 'wh-del';
      webhook.tenantId = tenantId;
      webhookRepository.findOne.mockResolvedValue(webhook);
      await service.deleteWebhook('wh-del');
      expect(webhookRepository.remove).toHaveBeenCalledWith(webhook);
    });
  });
});
