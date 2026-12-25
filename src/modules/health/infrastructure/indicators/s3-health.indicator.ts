import { HeadBucketCommand, S3Client } from '@aws-sdk/client-s3';
import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { HealthIndicatorResult, HealthIndicatorService } from '@nestjs/terminus';
import { toErrorMessage } from '../../../../common/utils/error.util';

@Injectable()
export class S3HealthIndicator {
  private readonly s3Client: S3Client;
  private readonly bucketName: string;

  constructor(
    private readonly configService: ConfigService,
    private readonly healthIndicatorService: HealthIndicatorService,
  ) {
    this.bucketName = this.configService.get<string>('S3_BUCKET') || 'softy-media';

    const endpoint = this.configService.get<string>('S3_ENDPOINT');
    const region = this.configService.get<string>('S3_REGION') || 'us-east-1';

    this.s3Client = new S3Client({
      endpoint,
      region,
      forcePathStyle: true, // Required for MinIO
      credentials: {
        accessKeyId: this.configService.get<string>('S3_ACCESS_KEY') || '',
        secretAccessKey: this.configService.get<string>('S3_SECRET_KEY') || '',
      },
    });
  }

  async isHealthy(key: string): Promise<HealthIndicatorResult> {
    const check = this.healthIndicatorService.check(key);
    try {
      await this.s3Client.send(new HeadBucketCommand({ Bucket: this.bucketName }));
      return check.up({ bucket: this.bucketName });
    } catch (error) {
      return check.down({ message: toErrorMessage(error) });
    }
  }
}
