import { InjectQueue } from '@nestjs/bullmq';
import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  RequestTimeoutException,
} from '@nestjs/common';
import { Queue } from 'bullmq';
import * as ipaddr from 'ipaddr.js';
import { createHmac, randomBytes, randomInt, randomUUID } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import * as https from 'node:https';
import { isIP } from 'node:net';
import { SelectQueryBuilder } from 'typeorm';
import { Webhook as StandardWebhook } from 'standardwebhooks';
import { WEBHOOK_CONSTANTS } from '../../../common/constants';
import { EncryptionService } from '../../../common/services/encryption.service';
import { TenantContextService } from '../../../common/services/tenant-context.service';
import { toErrorMessage } from '../../../common/utils/error.util';
import { MetricsFactory } from '../../../common/services/metrics.factory';
import { DeliveryStatus, WebhookDelivery } from '../domain/entities/webhook-delivery.entity';
import { Webhook } from '../domain/entities/webhook.entity';
import { WebhookDeliveryRepository } from '../infrastructure/webhook-delivery.repository';
import { WebhookRepository } from '../infrastructure/webhook.repository';
import { WEBHOOK_QUEUE, WebhookConfig, WebhookEvent, WebhookJobData } from './webhooks.types';
import { Counter } from 'prom-client';

/** Most of a receiver's reply we read; the rest is never downloaded. */
const MAX_RESPONSE_BYTES = 10_000;
/** A delivery still marked pending after this long was abandoned, so it may be replayed. */
const STALE_PENDING_MS = 10 * 60 * 1000;

type PLimit = typeof import('p-limit').default;
type ConcurrencyLimit = ReturnType<PLimit>;

/**
 * SSRF denylist for outbound webhook delivery (private / link-local / reserved).
 * Literals are intentional security controls — not reachable service endpoints.
 */
const SSRF_PRIVATE_IPV4_CIDRS = [
  '0.0.0.0/8', // NOSONAR S1313 — SSRF denylist
  '10.0.0.0/8', // NOSONAR S1313 — SSRF denylist
  '100.64.0.0/10', // NOSONAR S1313 — SSRF denylist
  '127.0.0.0/8', // NOSONAR S1313 — SSRF denylist
  '169.254.0.0/16', // NOSONAR S1313 — SSRF denylist
  '172.16.0.0/12', // NOSONAR S1313 — SSRF denylist
  '192.168.0.0/16', // NOSONAR S1313 — SSRF denylist
  '198.18.0.0/15', // NOSONAR S1313 — SSRF denylist
] as const;

const SSRF_PRIVATE_IPV6_CIDRS = [
  '::/96', // NOSONAR S1313 — SSRF denylist (unspecified, loopback and IPv4-compatible)
  '64:ff9b::/96', // NOSONAR S1313 — SSRF denylist (NAT64: carries any IPv4 address)
  '64:ff9b:1::/48', // NOSONAR S1313 — SSRF denylist (local-use NAT64)
  'fe80::/10', // NOSONAR S1313 — SSRF denylist
  'fc00::/7', // NOSONAR S1313 — SSRF denylist
] as const;

function normalizeWebhookEvents(rawEvents: unknown): string[] {
  if (Array.isArray(rawEvents)) {
    return rawEvents.filter((value): value is string => typeof value === 'string');
  }
  if (typeof rawEvents === 'string') {
    return rawEvents
      .split(',')
      .map((value) => value.trim())
      .filter((value) => value.length > 0);
  }
  return [];
}

@Injectable()
export class WebhookService {
  private readonly logger = new Logger(WebhookService.name);
  private readonly MAX_RETRIES = WEBHOOK_CONSTANTS.MAX_RETRIES;
  private readonly INITIAL_RETRY_DELAY = WEBHOOK_CONSTANTS.INITIAL_RETRY_DELAY;
  private readonly WEBHOOK_TIMEOUT = WEBHOOK_CONSTANTS.TIMEOUT;
  private readonly MIN_SECRET_LENGTH = WEBHOOK_CONSTANTS.MIN_SECRET_LENGTH;
  private concurrencyLimitPromise?: Promise<ConcurrencyLimit>;
  private readonly legacySignatureEmitCounter?: Counter<'tenant_id' | 'event_type'>;
  /** SSRF denylist — private/link-local/reserved ranges blocked for outbound webhooks. */
  private readonly PRIVATE_IPV4_CIDRS = SSRF_PRIVATE_IPV4_CIDRS;
  private readonly PRIVATE_IPV6_CIDRS = SSRF_PRIVATE_IPV6_CIDRS;

  private getConcurrencyLimit(): Promise<ConcurrencyLimit> {
    this.concurrencyLimitPromise ??= import('p-limit').then(({ default: pLimit }) =>
      pLimit(WEBHOOK_CONSTANTS.MAX_CONCURRENCY),
    );
    return this.concurrencyLimitPromise;
  }

  constructor(
    private readonly webhookRepository: WebhookRepository,
    private readonly webhookDeliveryRepository: WebhookDeliveryRepository,
    private readonly encryptionService: EncryptionService,
    @Optional()
    private readonly metricsFactory?: MetricsFactory,
    @Optional()
    @InjectQueue(WEBHOOK_QUEUE)
    private readonly webhookQueue?: Queue<WebhookJobData>,
  ) {
    if (this.metricsFactory) {
      this.legacySignatureEmitCounter = this.metricsFactory.getOrCreateCounter({
        name: 'webhook_legacy_signature_emit_total',
        help: 'Total number of legacy webhook signatures emitted',
        labelNames: ['tenant_id', 'event_type'],
      });
    }
  }

  /**
   * Register a webhook endpoint for a tenant (persisted in DB)
   */
  async registerWebhook(config: WebhookConfig): Promise<Webhook> {
    const tenantId = TenantContextService.getTenantIdOrThrow();

    // URL Validation
    let url: URL;
    try {
      url = new URL(config.url);
      if (url.protocol !== 'https:') {
        throw new Error('webhooks.invalid_protocol');
      }
    } catch (error) {
      this.logger.warn(`Invalid webhook URL for tenant ${tenantId}: ${config.url} (${toErrorMessage(error)})`);
      throw new BadRequestException('webhooks.invalid_url');
    }

    // SSRF Prevention
    const resolvedIps = await this.validateUrlNotPrivate(url);

    // Secret entropy validation
    if (config.secret.length < this.MIN_SECRET_LENGTH) {
      throw new BadRequestException({
        code: 'webhooks.secret_length',
        args: { min: this.MIN_SECRET_LENGTH },
      });
    }

    const encryptedSecret = this.encryptionService.encrypt(config.secret);

    const webhook = this.webhookRepository.create({
      url: config.url,
      secret: encryptedSecret,
      events: config.events,
      isActive: true,
      resolvedIps: resolvedIps.length > 0 ? resolvedIps : undefined,
      ipsResolvedAt: resolvedIps.length > 0 ? new Date() : undefined,
    });

    const saved = await this.webhookRepository.save(webhook);
    this.logger.log(`Registered and persisted webhook for tenant ${tenantId}: ${config.url}`);
    return saved;
  }

  async listWebhooks(): Promise<Webhook[]> {
    return this.webhookRepository.find({ order: { createdAt: 'DESC' } });
  }

  async getWebhook(id: string): Promise<Webhook> {
    const webhook = await this.webhookRepository.findOne({ where: { id } });
    if (!webhook) {
      throw new NotFoundException('webhooks.not_found');
    }
    return webhook;
  }

  async createWebhook(input: {
    url: string;
    events: string[];
    secret?: string;
  }): Promise<{ webhook: Webhook; secret: string }> {
    const secret = input.secret ?? this.generateSecret();
    const webhook = await this.registerWebhook({
      url: input.url,
      events: input.events,
      secret,
    });
    return { webhook, secret };
  }

  async updateWebhook(id: string, patch: { url?: string; events?: string[]; isActive?: boolean }): Promise<Webhook> {
    const webhook = await this.getWebhook(id);

    if (patch.url && patch.url !== webhook.url) {
      let url: URL;
      try {
        url = new URL(patch.url);
        if (url.protocol !== 'https:') {
          throw new Error('webhooks.invalid_protocol');
        }
      } catch (error) {
        this.logger.warn(`Invalid webhook URL update: ${patch.url} (${toErrorMessage(error)})`);
        throw new BadRequestException('webhooks.invalid_url');
      }
      const resolvedIps = await this.validateUrlNotPrivate(url);
      webhook.url = patch.url;
      webhook.resolvedIps = resolvedIps.length > 0 ? resolvedIps : null;
      webhook.ipsResolvedAt = resolvedIps.length > 0 ? new Date() : null;
    }

    if (patch.events) {
      webhook.events = patch.events;
    }
    if (typeof patch.isActive === 'boolean') {
      webhook.isActive = patch.isActive;
    }

    return this.webhookRepository.save(webhook);
  }

  async deleteWebhook(id: string): Promise<void> {
    const webhook = await this.getWebhook(id);
    await this.webhookRepository.remove(webhook);
  }

  async rotateSecret(id: string): Promise<{ webhook: Webhook; secret: string }> {
    const webhook = await this.getWebhook(id);
    const secret = this.generateSecret();
    webhook.secret = this.encryptionService.encrypt(secret);
    const saved = await this.webhookRepository.save(webhook);
    return { webhook: saved, secret };
  }

  async listDeliveries(options?: { webhookId?: string; limit?: number }): Promise<WebhookDelivery[]> {
    const limit = Math.min(Math.max(options?.limit ?? 50, 1), 200);
    const where = options?.webhookId ? { webhookId: options.webhookId } : {};
    return this.webhookDeliveryRepository.find({
      where,
      order: { createdAt: 'DESC' },
      take: limit,
    });
  }

  async replayDelivery(deliveryId: string): Promise<WebhookDelivery> {
    const delivery = await this.webhookDeliveryRepository.findOne({ where: { id: deliveryId } });
    if (!delivery) {
      throw new NotFoundException('webhooks.delivery_not_found');
    }
    const isAbandoned =
      delivery.status === DeliveryStatus.PENDING && delivery.updatedAt.getTime() < Date.now() - STALE_PENDING_MS;
    if (delivery.status !== DeliveryStatus.FAILED && delivery.status !== DeliveryStatus.RETRYING && !isAbandoned) {
      throw new BadRequestException('webhooks.delivery_not_replayable');
    }

    const webhook = await this.getWebhook(delivery.webhookId);
    const event = delivery.requestBody as unknown as WebhookEvent;
    if (!event?.type || !event?.tenantId) {
      throw new BadRequestException('webhooks.delivery_payload_invalid');
    }

    delivery.status = DeliveryStatus.PENDING;
    delivery.errorMessage = null;
    delivery.nextRetryAt = null;
    await this.webhookDeliveryRepository.save(delivery);

    await this.sendWebhookOnce(webhook, event, delivery);
    return this.webhookDeliveryRepository.findOne({ where: { id: deliveryId } }) as Promise<WebhookDelivery>;
  }

  toPublicWebhook(webhook: Webhook) {
    return {
      id: webhook.id,
      tenantId: webhook.tenantId,
      url: webhook.url,
      events: webhook.events,
      isActive: webhook.isActive,
      createdAt: webhook.createdAt,
      hasSecret: Boolean(webhook.secret),
    };
  }

  private generateSecret(): string {
    return randomBytes(Math.max(32, this.MIN_SECRET_LENGTH)).toString('base64url');
  }

  /**
   * Validate that a URL does not point to private/internal resources (SSRF prevention)
   */
  private async validateUrlNotPrivate(url: URL): Promise<string[]> {
    const hostname = url.hostname;
    const normalizedHostname = hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;

    // NOSONAR S1313 — SSRF denylist hostnames / loopback literals
    if (
      normalizedHostname === 'localhost' ||
      normalizedHostname === '127.0.0.1' || // NOSONAR S1313 — SSRF denylist
      normalizedHostname === '::1' || // NOSONAR S1313 — SSRF denylist
      normalizedHostname === '0.0.0.0' // NOSONAR S1313 — SSRF denylist
    ) {
      throw new BadRequestException('webhooks.localhost_denied');
    }

    if (isIP(normalizedHostname)) {
      if (this.isPrivateIp(normalizedHostname)) {
        throw new BadRequestException('webhooks.private_ip_denied');
      }
      return [normalizedHostname];
    }

    try {
      const addresses = await lookup(normalizedHostname, { all: true });
      const resolvedIps: string[] = [];
      for (const addr of addresses) {
        if (this.isPrivateIp(addr.address)) {
          throw new BadRequestException('webhooks.private_ip_denied');
        }
        resolvedIps.push(addr.address);
      }
      return resolvedIps;
    } catch (error) {
      if (error instanceof BadRequestException) {
        throw error;
      }
      this.logger.warn(`DNS lookup failed for ${normalizedHostname}: ${toErrorMessage(error)}`);
      throw new BadRequestException('webhooks.dns_lookup_failed');
    }
  }

  /**
   * Resolves the receiver again for every delivery, because hosts behind a CDN change addresses.
   * Each address must be public and the request connects to the returned one, so a second,
   * different DNS answer (rebinding) can never be used.
   */
  private async resolvePublicIp(url: URL): Promise<string> {
    const [ip] = await this.validateUrlNotPrivate(url);
    if (!ip) {
      throw new BadRequestException('webhooks.dns_lookup_failed');
    }
    return ip;
  }

  /**
   * Check if an IP address is in a private/reserved range
   */
  private isPrivateIp(ip: string): boolean {
    try {
      const parsedAddress = ipaddr.process(ip);

      if (parsedAddress.kind() === 'ipv4') {
        const ipv4Address = parsedAddress as ipaddr.IPv4;
        return this.PRIVATE_IPV4_CIDRS.some((cidr) => ipv4Address.match(ipaddr.IPv4.parseCIDR(cidr)));
      }

      const ipv6Address = parsedAddress as ipaddr.IPv6;
      return this.PRIVATE_IPV6_CIDRS.some((cidr) => ipv6Address.match(ipaddr.IPv6.parseCIDR(cidr)));
    } catch (error) {
      this.logger.warn(`isPrivateIp: failed to parse IP "${ip}", treating as private: ${toErrorMessage(error)}`);
      return true;
    }
  }

  /**
   * Outbound webhook POST with DNS-pinned IP and custom SSRF controls (GAP-SE-003).
   * `request-filtering-agent` was evaluated and removed — pinning + private-CIDR checks here are sufficient.
   */
  private async postPinnedJson(
    url: URL,
    pinnedIp: string,
    body: string,
    headers: Record<string, string>,
    signal: AbortSignal,
  ): Promise<{ statusCode: number; statusMessage: string; responseBody: string }> {
    return new Promise((resolve, reject) => {
      const req = https.request(
        {
          protocol: 'https:',
          hostname: pinnedIp,
          port: url.port ? Number(url.port) : 443,
          method: 'POST',
          path: `${url.pathname}${url.search}`,
          headers: {
            ...headers,
            Host: url.host,
            'Content-Length': Buffer.byteLength(body).toString(),
          },
          servername: url.hostname,
        },
        (res) => {
          const chunks: Buffer[] = [];
          let received = 0;
          const finish = () => {
            const statusCode = res.statusCode;
            if (typeof statusCode !== 'number') {
              reject(new Error('Missing response status code'));
              return;
            }
            const responseBody = Buffer.concat(chunks).subarray(0, MAX_RESPONSE_BYTES).toString('utf8');
            resolve({ statusCode, statusMessage: res.statusMessage ?? '', responseBody });
          };
          res.on('data', (chunk: Buffer) => {
            chunks.push(chunk);
            received += chunk.length;
            if (received >= MAX_RESPONSE_BYTES) {
              finish();
              res.destroy();
            }
          });
          res.on('end', finish);
          res.on('error', reject);
        },
      );

      const abortRequest = () => {
        const abortError = new Error('The operation was aborted');
        abortError.name = 'AbortError';
        req.destroy(abortError);
      };

      if (signal.aborted) {
        abortRequest();
      } else {
        signal.addEventListener('abort', abortRequest, { once: true });
      }

      req.setTimeout(this.WEBHOOK_TIMEOUT, abortRequest);

      req.on('error', (error) => {
        signal.removeEventListener('abort', abortRequest);
        reject(error);
      });

      req.on('close', () => {
        signal.removeEventListener('abort', abortRequest);
      });

      req.write(body);
      req.end();
    });
  }

  /**
   * Emit an event to all registered webhooks for the tenant.
   * If queue is available, jobs are enqueued for background processing.
   * Otherwise falls back to inline delivery with concurrency limit.
   */
  async emit(event: WebhookEvent, options?: { throwOnFailure?: boolean }): Promise<void> {
    const tenantId = event.tenantId;
    if (!tenantId) {
      throw new BadRequestException('common.tenant_missing');
    }

    await TenantContextService.run(tenantId, async () => {
      const qb = this.webhookRepository.createQueryBuilder('webhook');
      this.applyActiveEventFilter(qb, event.type);
      const webhooks = await qb.getMany();

      const deliveries = webhooks.map(async (webhook) => {
        const webhookEvents = normalizeWebhookEvents(webhook.events);

        if (webhookEvents.length === 0) {
          this.logger.warn(`Webhook ${webhook.id} has no events defined`);
          return;
        }

        if (!webhookEvents.includes(event.type) && !webhookEvents.includes('*')) {
          return;
        }

        if (this.webhookQueue) {
          await this.webhookQueue.add(
            `${event.type}-${webhook.id}`,
            {
              webhook: {
                id: webhook.id,
                tenantId: webhook.tenantId,
                url: webhook.url,
                secret: webhook.secret,
                events: webhookEvents,
              },
              event,
            },
            {
              attempts: 5,
              backoff: { type: 'exponential', delay: 30000 },
            },
          );
          this.logger.log(`Queued webhook ${event.type} for ${webhook.url}`);
        } else {
          const limit = await this.getConcurrencyLimit();
          return limit(() => this.sendWebhookWithRetry(webhook, event));
        }
      });

      const results = await Promise.allSettled(deliveries);
      if (options?.throwOnFailure) {
        const firstRejection = results.find((result): result is PromiseRejectedResult => result.status === 'rejected');
        if (firstRejection) {
          throw firstRejection.reason;
        }
      }
    });
  }

  private applyActiveEventFilter(qb: SelectQueryBuilder<Webhook>, eventType: string): void {
    qb.andWhere('webhook.isActive = :isActive', { isActive: true });

    qb.andWhere(
      `(
        webhook.events = :ev OR
        webhook.events = :wc OR
        :ev = ANY(string_to_array(COALESCE(webhook.events, ''), ',')) OR
        :wc = ANY(string_to_array(COALESCE(webhook.events, ''), ','))
      )`,
      {
        ev: eventType,
        wc: '*',
      },
    );
  }

  /**
   * Deliver webhook directly (called by processor or inline fallback)
   */
  async deliverWebhook(webhook: Webhook, event: WebhookEvent): Promise<void> {
    await TenantContextService.run(webhook.tenantId, async () => {
      const fullWebhook =
        webhook.resolvedIps === undefined
          ? await this.webhookRepository.findOne({
              where: { id: webhook.id },
            })
          : webhook;

      if (!fullWebhook) {
        throw new NotFoundException('webhooks.not_found');
      }

      const delivery = this.webhookDeliveryRepository.create({
        webhookId: fullWebhook.id,
        eventType: event.type,
        requestBody: event as unknown as Record<string, unknown>,
        status: DeliveryStatus.PENDING,
        maxAttempts: 1,
      });
      await this.webhookDeliveryRepository.save(delivery);

      await this.sendWebhookOnce(fullWebhook, event, delivery);
    });
  }

  /**
   * Send webhook with exponential backoff retry and jitter
   */
  private async sendWebhookWithRetry(webhook: Webhook, event: WebhookEvent): Promise<void> {
    const delivery = this.webhookDeliveryRepository.create({
      webhookId: webhook.id,
      eventType: event.type,
      requestBody: event as unknown as Record<string, unknown>,
      status: DeliveryStatus.PENDING,
      maxAttempts: this.MAX_RETRIES,
    });
    await this.webhookDeliveryRepository.save(delivery);

    for (let attempt = 0; attempt < this.MAX_RETRIES; attempt++) {
      try {
        await this.sendWebhookOnce(webhook, event, delivery);
        return;
      } catch (error) {
        if (attempt === this.MAX_RETRIES - 1) {
          const message = toErrorMessage(error);
          this.logger.error(`Webhook delivery failed to ${webhook.url} after ${this.MAX_RETRIES} attempts: ${message}`);
          throw error;
        }
        const baseDelay = this.INITIAL_RETRY_DELAY * Math.pow(2, attempt);
        const jitter = randomInt(0, Math.max(1, baseDelay));
        const delay = baseDelay + jitter;
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
  }

  /**
   * Single attempt to send webhook with timeout
   */
  private async sendWebhookOnce(webhook: Webhook, event: WebhookEvent, delivery?: WebhookDelivery): Promise<void> {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), this.WEBHOOK_TIMEOUT);
    const startMs = Date.now();
    let sentHeaders: Record<string, string> | undefined;

    // Everything that can fail is inside the try, so a failed delivery never stays PENDING.
    try {
      const url = new URL(webhook.url);
      if (url.protocol !== 'https:') {
        throw new BadRequestException('webhooks.invalid_protocol');
      }

      const pinnedIp = await this.resolvePublicIp(url);

      const timestamp = Date.now().toString();
      const body = JSON.stringify(event);

      const decryptedSecret = this.encryptionService.isEncrypted(webhook.secret)
        ? this.encryptionService.decrypt(webhook.secret)
        : webhook.secret;

      // Legacy X-Webhook-* headers — deprecated 2026-07-03 (GAP-SE-004 / T-101).
      // Consumers must migrate to Standard Webhooks (webhook-id, webhook-timestamp, webhook-signature).
      // Removal target: after deprecation window closes on 2026-07-03.
      const legacySignature = this.createSignature(`${timestamp}.${body}`, decryptedSecret);

      // Standard Header Signature
      const msgId = delivery ? delivery.id : randomUUID();
      const timestampNumber = Math.floor(Date.now() / 1000);
      const timestampDate = new Date(timestampNumber * 1000);
      const stdWh = new StandardWebhook(decryptedSecret, { format: 'raw' });
      const standardSignature = stdWh.sign(msgId, timestampDate, body);

      // Metric Increments
      if (this.legacySignatureEmitCounter) {
        this.legacySignatureEmitCounter.inc({
          tenant_id: webhook.tenantId,
          event_type: event.type,
        });
      }

      // Legacy headers (GAP-SE-004): remove after 2026-07-03 deprecation window; Standard Webhooks headers are canonical.
      // GAP-SE-004: Legacy X-Webhook-* headers retained until 2026-07-03 for consumer migration.
      // Standard headers: webhook-id, webhook-timestamp, webhook-signature.
      sentHeaders = {
        'Content-Type': 'application/json',
        // Legacy X-Webhook-* headers: deprecated 2026-07-03 — remove after consumer migration (GAP-SE-004 / T-101).
        'X-Webhook-Signature': legacySignature,
        'X-Webhook-Timestamp': timestamp,
        'X-Webhook-Event': event.type,
        'webhook-id': msgId,
        'webhook-timestamp': timestampNumber.toString(),
        'webhook-signature': standardSignature,
        'Webhook-Signature-Deprecation': '2026-07-03',
      };

      const response = await this.postPinnedJson(url, pinnedIp, body, sentHeaders, controller.signal);

      if (response.statusCode >= 300 && response.statusCode < 400) {
        throw new BadRequestException('webhooks.redirect_blocked');
      }

      if (response.statusCode < 200 || response.statusCode >= 300) {
        throw new Error(`HTTP ${response.statusCode}: ${response.statusMessage}`);
      }

      const durationMs = Date.now() - startMs;
      this.logger.log(`Webhook delivered to ${webhook.url} for event ${event.type}`);

      if (delivery) {
        delivery.requestHeaders = sentHeaders;
        delivery.recordSuccess(response.statusCode, response.responseBody, durationMs);
        await this.webhookDeliveryRepository.save(delivery);
      }
    } catch (error) {
      if (delivery) {
        const message = toErrorMessage(error);
        if (sentHeaders) delivery.requestHeaders = sentHeaders;
        delivery.recordFailure(message);
        await this.webhookDeliveryRepository.save(delivery);
      }
      if (error instanceof Error && error.name === 'AbortError') {
        throw new RequestTimeoutException('webhooks.request_timeout');
      }
      throw error;
    } finally {
      clearTimeout(timeoutId);
    }
  }

  /**
   * Create HMAC-SHA256 signature for webhook payload
   */
  private createSignature(payload: string, secret: string): string {
    return createHmac('sha256', secret).update(payload).digest('hex');
  }
}
