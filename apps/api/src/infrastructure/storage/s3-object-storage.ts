import { Inject, Injectable } from '@nestjs/common';
import { HeadObjectCommand, PutObjectCommand, type S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { APP_CONFIG } from '../../config/config.module';
import { type AppConfig } from '../../config/env';
import {
  type ObjectStorage,
  type PresignedUpload,
} from '../../modules/documents/ports/object-storage.port';
import { S3_CLIENT, S3_PRESIGN_CLIENT } from './storage.tokens';

/** Adapter: the ObjectStorage port on top of the AWS SDK (works with RustFS and S3). */
@Injectable()
export class S3ObjectStorage implements ObjectStorage {
  constructor(
    @Inject(S3_CLIENT) private readonly client: S3Client,
    @Inject(S3_PRESIGN_CLIENT) private readonly presignClient: S3Client,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  async presignUpload(input: {
    key: string;
    contentType: string;
    sizeBytes: number;
    expiresInSeconds: number;
  }): Promise<PresignedUpload> {
    const command = new PutObjectCommand({
      Bucket: this.config.storage.bucket,
      Key: input.key,
      ContentType: input.contentType,
      // Signed, so the storage server rejects a body of any other length.
      ContentLength: input.sizeBytes,
    });
    const url = await getSignedUrl(this.presignClient, command, {
      expiresIn: input.expiresInSeconds,
      signableHeaders: new Set(['content-type', 'content-length']),
    });
    return {
      url,
      method: 'PUT',
      headers: { 'Content-Type': input.contentType },
      expiresAt: new Date(Date.now() + input.expiresInSeconds * 1000),
    };
  }

  async head(key: string): Promise<{ sizeBytes: number } | null> {
    try {
      const res = await this.client.send(
        new HeadObjectCommand({ Bucket: this.config.storage.bucket, Key: key }),
        { abortSignal: AbortSignal.timeout(10_000) },
      );
      return { sizeBytes: res.ContentLength ?? 0 };
    } catch (err) {
      const status = (err as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
      if (status === 404 || (err as { name?: string }).name === 'NotFound') return null;
      throw err;
    }
  }
}
