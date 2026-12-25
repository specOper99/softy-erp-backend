import { getQueueToken } from '@nestjs/bullmq';
import type { INestApplication } from '@nestjs/common';
import { createHmac } from 'node:crypto';
import { DataSource } from 'typeorm';
import { TenantContextService } from '../src/common/services/tenant-context.service';
import { WebhookService } from '../src/modules/webhooks/application/webhooks.service';
import { DeliveryStatus, WebhookDelivery } from '../src/modules/webhooks/domain/entities/webhook-delivery.entity';
import { createE2eApp } from './utils/create-e2e-app';
import { seedTestDatabase } from './utils/seed-data';
import { WebhookReceiver } from './utils/webhook-receiver';

describe('Webhooks Load E2E Tests', () => {
  const WEBHOOK_COUNT = 50;
  // A public address, because the service refuses private ones. The receiver takes the requests instead.
  const PUBLIC_IP = '93.184.216.34';
  const secretOf = (index: number) => `very-long-secret_key_for_testing_${index}`;

  const receiver = new WebhookReceiver();
  let app: INestApplication;
  let tenantId: string;

  beforeAll(async () => {
    // Without a queue the service delivers inline.
    app = await createE2eApp((builder) => builder.overrideProvider(getQueueToken('webhook')).useValue(null));
    tenantId = (await seedTestDatabase(app.get(DataSource))).tenantId;
    await receiver.start();
  });

  afterAll(async () => {
    await receiver.stop();
    await app.close();
  });

  it('should handle high volume of webhooks concurrently', async () => {
    const webhookService = app.get(WebhookService);
    for (let i = 0; i < WEBHOOK_COUNT; i++) {
      await TenantContextService.run(tenantId, () =>
        webhookService.registerWebhook({
          url: `https://${PUBLIC_IP}/webhook-${i}`,
          secret: secretOf(i),
          events: ['booking.created'],
        }),
      );
    }

    const event = {
      type: 'booking.created' as const,
      tenantId,
      payload: { id: 'test-booking-id' },
      timestamp: new Date().toISOString(),
    };
    await webhookService.emit(event);

    expect(receiver.received).toHaveLength(WEBHOOK_COUNT);
    expect(new Set(receiver.received.map(({ path }) => path)).size).toBe(WEBHOOK_COUNT);
    for (const { target, path, headers, body } of receiver.received) {
      const signature = createHmac('sha256', secretOf(Number(path.replace('/webhook-', ''))))
        .update(`${String(headers['x-webhook-timestamp'])}.${body}`)
        .digest('hex');
      expect(target).toBe(`${PUBLIC_IP}:443`);
      expect(headers['x-webhook-signature']).toBe(signature);
      expect(JSON.parse(body)).toEqual(event);
    }

    const deliveries = await app.get(DataSource).getRepository(WebhookDelivery).findBy({ tenantId });
    expect(deliveries).toHaveLength(WEBHOOK_COUNT);
    expect(deliveries.every(({ status }) => status === DeliveryStatus.SUCCESS)).toBe(true);
  });
});
