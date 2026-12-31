import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import { APP_CONFIG } from '../../config/config.module';
import { type AppConfig } from '../../config/env';
import { Prisma } from '../../generated/prisma/client';
import { DocumentStatus } from '../../generated/prisma/enums';
import { type TenantAuthContext } from '../../common/http/auth-context';
import { AppError } from '../../common/http/app-error';
import { uuidv7 } from '../../common/ids/uuid-v7';
import { type RequestMeta } from '../../common/http/request-meta';
import { TenantDatabase, type Tx } from '../../infrastructure/database/tenant-database';
import { AuditService } from '../audit/audit.service';
import { EventType, Topic } from '../outbox/events';
import { OutboxService } from '../outbox/outbox.service';
import { QuotaService } from '../usage/quota.service';
import { buildStorageKey, validateUpload } from './document-rules';
import { type ObjectStorage, type PresignedUpload } from './ports/object-storage.port';
import { OBJECT_STORAGE } from './ports/object-storage.tokens';

export interface DocumentView {
  id: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  status: DocumentStatus;
  failureCode: string | null;
  failureReason: string | null;
  pageCount: number | null;
  chunkCount: number | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface UploadTicket {
  document: DocumentView;
  upload: PresignedUpload;
}

export interface DocumentPage {
  items: DocumentView[];
  /** Pass back as ?cursor= for the next page; null on the last page. */
  nextCursor: string | null;
}

const documentSelect = {
  id: true,
  filename: true,
  mimeType: true,
  sizeBytes: true,
  status: true,
  failureCode: true,
  failureReason: true,
  pageCount: true,
  chunkCount: true,
  createdAt: true,
  updatedAt: true,
} as const;

const notFound = (): AppError =>
  new AppError(HttpStatus.NOT_FOUND, 'DOCUMENT_NOT_FOUND', 'Document not found.');

@Injectable()
export class DocumentsService {
  constructor(
    private readonly db: TenantDatabase,
    private readonly audit: AuditService,
    private readonly outbox: OutboxService,
    private readonly quota: QuotaService,
    @Inject(OBJECT_STORAGE) private readonly storage: ObjectStorage,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  /**
   * Step 1 of an upload: validate, register the document and hand back a
   * presigned URL. The file itself goes straight from the browser to storage.
   * RLS scopes every query to the caller's organization.
   */
  async createUpload(
    auth: TenantAuthContext,
    input: { filename: string; mimeType: string; sizeBytes: number; checksumSha256: string },
    meta: RequestMeta,
  ): Promise<UploadTicket> {
    const file = validateUpload(input, this.config.uploads.maxBytes);

    let created: { id: string; storageKey: string; mimeType: string; sizeBytes: number };
    let view: DocumentView;
    try {
      ({ created, view } = await this.db.run(auth, async (tx) => {
        const existing = await tx.document.findFirst({
          where: {
            organizationId: auth.tenantId,
            checksumSha256: input.checksumSha256,
            deletedAt: null,
          },
        });
        if (existing !== null) {
          // An abandoned upload (never confirmed) can simply be resumed.
          if (existing.status === DocumentStatus.PENDING_UPLOAD) {
            return {
              created: existing,
              view: await tx.document.findUniqueOrThrow({
                where: { id: existing.id },
                select: documentSelect,
              }),
            };
          }
          throw new AppError(
            HttpStatus.CONFLICT,
            'DUPLICATE_DOCUMENT',
            `This file was already uploaded as "${existing.filename}".`,
          );
        }

        // Plan limits on documents and storage (a resumed pending upload above is already counted).
        await this.quota.assertCanStore(tx, auth, file.sizeBytes);

        const id = uuidv7();
        const row = await tx.document.create({
          data: {
            id,
            organizationId: auth.tenantId,
            uploadedById: auth.userId,
            filename: file.filename,
            mimeType: file.mimeType,
            sizeBytes: file.sizeBytes,
            checksumSha256: input.checksumSha256,
            storageKey: buildStorageKey(auth.tenantId, id),
          },
          select: { ...documentSelect, storageKey: true },
        });
        await this.audit.record(tx, auth.tenantId, {
          action: 'document.upload_requested',
          actorUserId: auth.userId,
          resourceType: 'document',
          resourceId: id,
          metadata: { sizeBytes: file.sizeBytes, mimeType: file.mimeType },
          meta,
        });
        return { created: row, view: row };
      }));
    } catch (err) {
      // Two simultaneous uploads of the same file: the partial unique index decides.
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        throw new AppError(
          HttpStatus.CONFLICT,
          'DUPLICATE_DOCUMENT',
          'This file was already uploaded.',
        );
      }
      throw err;
    }

    const upload = await this.storage.presignUpload({
      key: created.storageKey,
      contentType: created.mimeType,
      sizeBytes: created.sizeBytes,
      expiresInSeconds: this.config.uploads.urlTtlSeconds,
    });
    return { document: view, upload };
  }

  /**
   * Step 2: the browser says "uploaded". We do not trust that: check the object
   * exists with the declared size, then QUEUE the document and the event in one
   * transaction. Calling it again is harmless.
   */
  async confirm(
    auth: TenantAuthContext,
    documentId: string,
    meta: RequestMeta,
  ): Promise<DocumentView> {
    const doc = await this.db.run(auth, (tx) =>
      tx.document.findFirst({ where: { id: documentId, deletedAt: null } }),
    );
    if (doc === null) throw notFound();
    if (doc.status !== DocumentStatus.PENDING_UPLOAD) return this.view(auth, documentId);

    // Network call to storage happens outside any database transaction.
    const object = await this.storage.head(doc.storageKey);
    if (object === null) {
      throw new AppError(
        HttpStatus.CONFLICT,
        'UPLOAD_NOT_FOUND',
        'The file has not been uploaded yet. Upload it, then confirm.',
      );
    }
    if (object.sizeBytes !== doc.sizeBytes) {
      await this.markFailed(
        auth,
        doc.id,
        'UPLOAD_SIZE_MISMATCH',
        'The uploaded file size did not match.',
      );
      throw new AppError(
        HttpStatus.UNPROCESSABLE_ENTITY,
        'UPLOAD_SIZE_MISMATCH',
        'The uploaded file size did not match. Upload it again.',
      );
    }

    return this.db.run(auth, async (tx) => {
      // Conditional update: only one of two racing confirms wins the transition.
      const moved = await tx.document.updateMany({
        where: { id: doc.id, status: DocumentStatus.PENDING_UPLOAD },
        data: { status: DocumentStatus.QUEUED },
      });
      if (moved.count === 1) {
        await this.requestIngestion(tx, auth.tenantId, doc, meta);
        await this.audit.record(tx, auth.tenantId, {
          action: 'document.queued',
          actorUserId: auth.userId,
          resourceType: 'document',
          resourceId: doc.id,
          meta,
        });
      }
      return tx.document.findUniqueOrThrow({ where: { id: doc.id }, select: documentSelect });
    });
  }

  /** Reprocess a FAILED document. A new version keeps stale events from the old run harmless. */
  async retry(
    auth: TenantAuthContext,
    documentId: string,
    meta: RequestMeta,
  ): Promise<DocumentView> {
    return this.db.run(auth, async (tx) => {
      const doc = await tx.document.findFirst({ where: { id: documentId, deletedAt: null } });
      if (doc === null) throw notFound();
      if (doc.status !== DocumentStatus.FAILED) {
        throw new AppError(
          HttpStatus.CONFLICT,
          'NOT_RETRYABLE',
          'Only documents that failed processing can be retried.',
        );
      }
      const next = { ...doc, version: doc.version + 1 };
      await tx.document.update({
        where: { id: doc.id },
        data: {
          status: DocumentStatus.QUEUED,
          version: next.version,
          failureCode: null,
          failureReason: null,
        },
      });
      await this.requestIngestion(tx, auth.tenantId, next, meta);
      await this.audit.record(tx, auth.tenantId, {
        action: 'document.retry_requested',
        actorUserId: auth.userId,
        resourceType: 'document',
        resourceId: doc.id,
        metadata: { version: next.version },
        meta,
      });
      return tx.document.findUniqueOrThrow({ where: { id: doc.id }, select: documentSelect });
    });
  }

  async list(
    auth: TenantAuthContext,
    query: { cursor?: string | undefined; limit: number; status?: DocumentStatus | undefined },
  ): Promise<DocumentPage> {
    return this.db.run(auth, async (tx) => {
      // UUIDv7 ids sort by creation time, so the id itself is a stable cursor.
      const rows = await tx.document.findMany({
        where: {
          organizationId: auth.tenantId,
          deletedAt: null,
          ...(query.status !== undefined && { status: query.status }),
          ...(query.cursor !== undefined && { id: { lt: query.cursor } }),
        },
        orderBy: { id: 'desc' },
        take: query.limit + 1,
        select: documentSelect,
      });
      const items = rows.slice(0, query.limit);
      const last = items.at(-1);
      return { items, nextCursor: rows.length > query.limit && last ? last.id : null };
    });
  }

  get(auth: TenantAuthContext, documentId: string): Promise<DocumentView> {
    return this.view(auth, documentId);
  }

  /**
   * Soft delete now; the worker purges chunks and the stored file when it
   * receives the event. Retrieval (Phase 3) must exclude deleted documents.
   */
  async remove(auth: TenantAuthContext, documentId: string, meta: RequestMeta): Promise<void> {
    await this.db.run(auth, async (tx) => {
      const doc = await tx.document.findFirst({ where: { id: documentId, deletedAt: null } });
      if (doc === null) throw notFound();
      await tx.document.update({ where: { id: doc.id }, data: { deletedAt: new Date() } });
      await this.outbox.enqueue(tx, {
        tenantId: auth.tenantId,
        topic: Topic.DocumentDeleted,
        eventType: EventType.DocumentDeleted,
        aggregateType: 'document',
        aggregateId: doc.id,
        payload: { documentId: doc.id, storageKey: doc.storageKey },
        correlationId: meta.requestId,
      });
      await this.audit.record(tx, auth.tenantId, {
        action: 'document.deleted',
        actorUserId: auth.userId,
        resourceType: 'document',
        resourceId: doc.id,
        meta,
      });
    });
  }

  private async view(auth: TenantAuthContext, documentId: string): Promise<DocumentView> {
    const doc = await this.db.run(auth, (tx) =>
      tx.document.findFirst({ where: { id: documentId, deletedAt: null }, select: documentSelect }),
    );
    if (doc === null) throw notFound();
    return doc;
  }

  private requestIngestion(
    tx: Tx,
    tenantId: string,
    doc: {
      id: string;
      version: number;
      storageKey: string;
      filename: string;
      mimeType: string;
      sizeBytes: number;
      checksumSha256: string;
    },
    meta: RequestMeta,
  ): Promise<string> {
    return this.outbox.enqueue(tx, {
      tenantId,
      topic: Topic.IngestionRequested,
      eventType: EventType.IngestionRequested,
      aggregateType: 'document',
      aggregateId: doc.id,
      payload: {
        documentId: doc.id,
        documentVersion: doc.version,
        storageKey: doc.storageKey,
        filename: doc.filename,
        mimeType: doc.mimeType,
        sizeBytes: doc.sizeBytes,
        checksumSha256: doc.checksumSha256,
      },
      correlationId: meta.requestId,
    });
  }

  private async markFailed(
    auth: TenantAuthContext,
    documentId: string,
    code: string,
    reason: string,
  ): Promise<void> {
    await this.db.run(auth, (tx) =>
      tx.document.updateMany({
        where: { id: documentId, status: DocumentStatus.PENDING_UPLOAD },
        data: { status: DocumentStatus.FAILED, failureCode: code, failureReason: reason },
      }),
    );
  }
}
