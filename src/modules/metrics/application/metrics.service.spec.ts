import type { TestingModule } from '@nestjs/testing';
import { Test } from '@nestjs/testing';
import { createMockMetricsFactory } from '../../../../test/helpers/mock-factories';
import { MetricsFactory } from '../../../common/services/metrics.factory';
import { MetricsService } from './metrics.service';

describe('MetricsService', () => {
  let service: MetricsService;

  const mockMetricsFactory = createMockMetricsFactory();

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        MetricsService,
        {
          provide: MetricsFactory,
          useValue: mockMetricsFactory,
        },
      ],
    }).compile();

    service = module.get<MetricsService>(MetricsService);
  });

  afterEach(() => {
    // Reset environment variables
    delete process.env.METRICS_TOKEN;
    delete process.env.METRICS_ALLOW_ANON;
    delete process.env.NODE_ENV;
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('getMetrics', () => {
    it('should return metrics as string', async () => {
      const result = await service.getMetrics();

      expect(typeof result).toBe('string');
      expect(result).toContain('softy_'); // Custom prefix
    });
  });

  describe('getContentType', () => {
    it('should return prometheus content type', () => {
      const result = service.getContentType();

      expect(result).toContain('text/plain');
    });
  });

  describe('isMetricsRequestAuthorized', () => {
    it.each([
      {
        name: 'no token required in non-prod',
        env: { NODE_ENV: 'development', METRICS_ALLOW_ANON: 'true', METRICS_TOKEN: undefined },
        authHeader: undefined as string | undefined,
        expected: true,
      },
      {
        name: 'no token required in production',
        env: { NODE_ENV: 'production', METRICS_ALLOW_ANON: 'true', METRICS_TOKEN: undefined },
        authHeader: undefined as string | undefined,
        expected: false,
      },
      {
        name: 'no token and anonymous metrics disabled',
        env: { NODE_ENV: 'development', METRICS_ALLOW_ANON: 'false', METRICS_TOKEN: undefined },
        authHeader: undefined as string | undefined,
        expected: false,
      },
      {
        name: 'valid token provided',
        env: { NODE_ENV: 'development', METRICS_ALLOW_ANON: 'false', METRICS_TOKEN: 'test-metrics-token' },
        authHeader: 'Bearer test-metrics-token',
        expected: true,
      },
      {
        name: 'invalid token provided',
        env: { NODE_ENV: 'development', METRICS_ALLOW_ANON: 'false', METRICS_TOKEN: 'test-metrics-token' },
        authHeader: 'Bearer wrong-token',
        expected: false,
      },
      {
        name: 'no auth header and token required',
        env: { NODE_ENV: 'development', METRICS_ALLOW_ANON: 'false', METRICS_TOKEN: 'test-metrics-token' },
        authHeader: undefined as string | undefined,
        expected: false,
      },
      {
        name: 'auth header is not a string',
        env: { NODE_ENV: 'development', METRICS_ALLOW_ANON: 'false', METRICS_TOKEN: 'test-metrics-token' },
        authHeader: undefined as string | undefined,
        expected: false,
      },
    ])('should return $expected when $name', ({ env, authHeader, expected }) => {
      process.env.NODE_ENV = env.NODE_ENV;
      process.env.METRICS_ALLOW_ANON = env.METRICS_ALLOW_ANON;
      if (env.METRICS_TOKEN === undefined) {
        delete process.env.METRICS_TOKEN;
      } else {
        process.env.METRICS_TOKEN = env.METRICS_TOKEN;
      }

      expect(service.isMetricsRequestAuthorized(authHeader)).toBe(expected);
    });
  });

  describe('shouldHideMetricsInProduction', () => {
    it('should return true in production without token', () => {
      process.env.NODE_ENV = 'production';
      delete process.env.METRICS_TOKEN;

      const result = service.shouldHideMetricsInProduction();

      expect(result).toBe(true);
    });

    it('should return false in production with token', () => {
      process.env.NODE_ENV = 'production';
      process.env.METRICS_TOKEN = 'test-metrics-token';

      const result = service.shouldHideMetricsInProduction();

      expect(result).toBe(false);
    });

    it('should return false in non-production', () => {
      process.env.NODE_ENV = 'development';

      const result = service.shouldHideMetricsInProduction();

      expect(result).toBe(false);
    });
  });

  describe('setOutboxPendingStats / setDbPoolStats', () => {
    it('sets outbox pending gauges', () => {
      service.setOutboxPendingStats(12, 45.5);
      expect(service.outboxPendingGauge.set).toHaveBeenCalledWith(12);
      expect(service.outboxPendingAgeP95Seconds.set).toHaveBeenCalledWith(45.5);
    });

    it('clamps negative outbox values', () => {
      service.setOutboxPendingStats(-1, -2);
      expect(service.outboxPendingGauge.set).toHaveBeenCalledWith(0);
      expect(service.outboxPendingAgeP95Seconds.set).toHaveBeenCalledWith(0);
    });

    it('sets db pool gauges', () => {
      service.setDbPoolStats(3, 20, 10);
      expect(service.dbPoolWaiting.set).toHaveBeenCalledWith(3);
      expect(service.dbPoolTotal.set).toHaveBeenCalledWith(20);
      expect(service.dbPoolIdle.set).toHaveBeenCalledWith(10);
    });
  });
});
