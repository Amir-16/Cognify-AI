import { Inject, Module, type OnApplicationShutdown } from '@nestjs/common';
import { S3Client } from '@aws-sdk/client-s3';
import { APP_CONFIG } from '../../config/config.module';
import { type AppConfig } from '../../config/env';
import { OBJECT_STORAGE } from '../../modules/documents/ports/object-storage.tokens';
import { S3ObjectStorage } from './s3-object-storage';
import { S3_CLIENT, S3_PRESIGN_CLIENT } from './storage.tokens';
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
    {
      // Signing is offline (no network call), so this client only needs the public endpoint.
      provide: S3_PRESIGN_CLIENT,
      inject: [APP_CONFIG],
      useFactory: (config: AppConfig) =>
        new S3Client({
          region: config.storage.region,
          ...(config.storage.publicEndpoint !== undefined && {
            endpoint: config.storage.publicEndpoint,
          }),
          forcePathStyle: config.storage.forcePathStyle,
          ...(config.storage.credentials !== undefined && {
            credentials: config.storage.credentials,
          }),
        }),
    },
    S3ObjectStorage,
    { provide: OBJECT_STORAGE, useExisting: S3ObjectStorage },
    StorageHealthIndicator,
  ],
  exports: [S3_CLIENT, OBJECT_STORAGE, StorageHealthIndicator],
})
export class StorageModule implements OnApplicationShutdown {
  constructor(
    @Inject(S3_CLIENT) private readonly client: S3Client,
    @Inject(S3_PRESIGN_CLIENT) private readonly presignClient: S3Client,
  ) {}

  onApplicationShutdown(): void {
    this.client.destroy();
    this.presignClient.destroy();
  }
}
