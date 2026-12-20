import { Inject, Module, type OnApplicationShutdown } from '@nestjs/common';
import { S3Client } from '@aws-sdk/client-s3';
import { APP_CONFIG } from '../../config/config.module';
import { type AppConfig } from '../../config/env';
import { S3_CLIENT } from './storage.tokens';
import { StorageHealthIndicator } from './storage.health';

/**
 * S3-compatible object storage: RustFS locally (ADR 0005), Amazon S3 in the cloud.
 * Only the endpoint and credentials differ between the two.
 */
@Module({
  providers: [
    {
      provide: S3_CLIENT,
      inject: [APP_CONFIG],
      useFactory: (config: AppConfig) =>
        new S3Client({
          region: config.storage.region,
          ...(config.storage.endpoint !== undefined && { endpoint: config.storage.endpoint }),
          forcePathStyle: config.storage.forcePathStyle,
          // Undefined credentials = AWS default chain (IAM role in the cloud).
          ...(config.storage.credentials !== undefined && {
            credentials: config.storage.credentials,
          }),
          requestHandler: { connectionTimeout: 5_000, requestTimeout: 15_000 },
        }),
    },
    StorageHealthIndicator,
  ],
  exports: [S3_CLIENT, StorageHealthIndicator],
})
export class StorageModule implements OnApplicationShutdown {
  constructor(@Inject(S3_CLIENT) private readonly client: S3Client) {}

  onApplicationShutdown(): void {
    this.client.destroy();
  }
}
