/** What the documents module needs from object storage. Adapters: S3 (RustFS locally, S3 in the cloud). */
export interface PresignedUpload {
  url: string;
  method: 'PUT';
  /** The browser must send exactly these headers, or the signature check fails. */
  headers: Record<string, string>;
  expiresAt: Date;
}

export interface ObjectStorage {
  /** A short-lived URL that allows ONE key to be written, with this exact type and size. */
  presignUpload(input: {
    key: string;
    contentType: string;
    sizeBytes: number;
    expiresInSeconds: number;
  }): Promise<PresignedUpload>;

  /** Size of the stored object, or null if it does not exist. */
  head(key: string): Promise<{ sizeBytes: number } | null>;
}
