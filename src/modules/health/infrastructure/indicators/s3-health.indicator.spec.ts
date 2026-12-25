import type { HeadBucketCommandOutput } from '@aws-sdk/client-s3';
import { HeadBucketCommand } from '@aws-sdk/client-s3';
import { ConfigService } from '@nestjs/config';
import { HealthIndicatorService } from '@nestjs/terminus';
import type { TestingModule } from '@nestjs/testing';
import { Test } from '@nestjs/testing';
import { S3HealthIndicator } from './s3-health.indicator';

const mockSend = jest.fn();

jest.mock('@aws-sdk/client-s3', () => {
  return {
    S3Client: jest.fn().mockImplementation(() => {
      return {
        send: mockSend,
      };
    }),
    HeadBucketCommand: jest.fn(),
  };
});

describe('S3HealthIndicator', () => {
  let indicator: S3HealthIndicator;

  const mockConfig = {
    S3_BUCKET: 'test-bucket',
    S3_ENDPOINT: 'http://localhost:9000',
    S3_REGION: 'us-east-1',
    S3_ACCESS_KEY: 'test-access-key',
    S3_SECRET_KEY: 'test-secret-key-placeholder',
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        S3HealthIndicator,
        HealthIndicatorService,
        {
          provide: ConfigService,
          useValue: {
            get: jest.fn((key) => mockConfig[key as keyof typeof mockConfig]),
          },
        },
      ],
    }).compile();

    indicator = module.get<S3HealthIndicator>(S3HealthIndicator);
  });

  it('should be defined', () => {
    expect(indicator).toBeDefined();
  });

  describe('isHealthy', () => {
    beforeEach(() => {
      mockSend.mockClear();
    });

    it('should return up status if S3 is responsive', async () => {
      mockSend.mockResolvedValue({} as unknown as HeadBucketCommandOutput);

      const result = await indicator.isHealthy('s3');

      expect(result).toEqual({
        s3: { status: 'up', bucket: 'test-bucket' },
      });
      expect(mockSend).toHaveBeenCalledWith(expect.any(HeadBucketCommand));
    });

    it('should return down status if S3 check fails', async () => {
      mockSend.mockRejectedValue(new Error('Connection error'));

      const result = await indicator.isHealthy('s3');
      expect(result).toEqual({
        s3: { status: 'down', message: 'Connection error' },
      });
    });

    it('should handle non-Error rejection', async () => {
      mockSend.mockRejectedValue('String Error');
      const result = await indicator.isHealthy('s3');
      expect(result.s3.status).toBe('down');
      expect(result.s3).toMatchObject({ message: expect.any(String) });
    });
  });

  describe('configuration fallbacks', () => {
    it('should use default values', async () => {
      const module: TestingModule = await Test.createTestingModule({
        providers: [
          S3HealthIndicator,
          HealthIndicatorService,
          {
            provide: ConfigService,
            useValue: {
              get: jest.fn().mockReturnValue(undefined),
            },
          },
        ],
      }).compile();

      const instance = module.get<S3HealthIndicator>(S3HealthIndicator);
      expect(instance).toBeDefined();
    });
  });
});
