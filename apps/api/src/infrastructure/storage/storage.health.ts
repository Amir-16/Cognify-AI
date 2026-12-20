import { Inject, Injectable } from '@nestjs/common';
import { HeadBucketCommand, type S3Client } from '@aws-sdk/client-s3';
import { APP_CONFIG } from '../../config/config.module';
import { type AppConfig } from '../../config/env';
import { type HealthIndicator } from '../../modules/health/health-indicator';
import { S3_CLIENT } from './storage.tokens';

@Injectable()
export class StorageHealthIndicator implements HealthIndicator {
  readonly name = 'storage';

  constructor(
    @Inject(S3_CLIENT) private readonly client: S3Client,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  /** Confirms the bucket exists and our credentials can reach it. */
  async check(): Promise<void> {
    await this.client.send(new HeadBucketCommand({ Bucket: this.config.storage.bucket }), {
      abortSignal: AbortSignal.timeout(this.config.health.timeoutMs),
    });
  }
}
