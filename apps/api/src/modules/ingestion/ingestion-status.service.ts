import { Injectable, Logger } from '@nestjs/common';
import { DocumentStatus } from '../../generated/prisma/enums';
import { TenantDatabase } from '../../infrastructure/database/tenant-database';
import { AuditService } from '../audit/audit.service';
import { draft } from '../usage/usage-events';
import { UsageService } from '../usage/usage.service';
import { type IngestionOutcome, nextStatusAfter } from '../documents/document-rules';
import {
  envelopeSchema,
  EventType,
  ingestionCompletedPayload,
  ingestionFailedPayload,
  ingestionStartedPayload,
} from '../outbox/events';

export const CONSUMER_NAME = 'api.ingestion-status';

export type HandleResult = 'applied' | 'duplicate' | 'ignored' | 'invalid';

const noRequest = { ip: null, userAgent: null } as const;

/**
 * Applies the worker's progress events to `documents.status`: the single place
 * where the status state machine runs (guidelines §3.4).
 *
 * Idempotent: the processed_events row is written in the same transaction as
 * the status change, so a redelivered event is detected and skipped, and a
 * crash between "apply" and "record" is impossible.
 */
@Injectable()
export class IngestionStatusService {
  private readonly logger = new Logger(IngestionStatusService.name);

  constructor(
    private readonly db: TenantDatabase,
    private readonly audit: AuditService,
    private readonly usage: UsageService,
  ) {}

  /** Never throws for bad input (a poison message must not block the partition); throws for transient DB errors. */
  async handle(raw: unknown): Promise<HandleResult> {
    const envelope = envelopeSchema.safeParse(raw);
    if (!envelope.success) {
      this.logger.warn('Dropping malformed event envelope');
      return 'invalid';
    }
    const { eventId, eventType, tenantId, payload } = envelope.data;

    switch (eventType) {
      case EventType.IngestionStarted: {
        const p = ingestionStartedPayload.safeParse(payload);
        return p.success
          ? this.apply(eventId, tenantId, p.data.documentId, p.data.documentVersion, 'started', {})
          : this.invalid(eventType);
      }
      case EventType.IngestionCompleted: {
        const p = ingestionCompletedPayload.safeParse(payload);
        return p.success
          ? this.apply(eventId, tenantId, p.data.documentId, p.data.documentVersion, 'completed', {
              chunkCount: p.data.chunkCount,
              pageCount: p.data.pageCount,
              embedding: { model: p.data.embeddingModel, tokens: p.data.embeddingTokens ?? 0 },
            })
          : this.invalid(eventType);
      }
      case EventType.IngestionFailed: {
        const p = ingestionFailedPayload.safeParse(payload);
        return p.success
          ? this.apply(eventId, tenantId, p.data.documentId, p.data.documentVersion, 'failed', {
              failureCode: p.data.code,
              failureReason: p.data.reason,
            })
          : this.invalid(eventType);
      }
      default:
        this.logger.warn({ eventType }, 'Ignoring unknown event type');
        return 'invalid';
    }
  }

  private invalid(eventType: string): HandleResult {
    this.logger.warn({ eventType }, 'Dropping event with an invalid payload');
    return 'invalid';
  }

  private apply(
    eventId: string,
    tenantId: string,
    documentId: string,
    documentVersion: number,
    outcome: IngestionOutcome,
    fields: {
      chunkCount?: number;
      pageCount?: number | null;
      embedding?: { model: string; tokens: number };
      failureCode?: string;
      failureReason?: string;
    },
  ): Promise<HandleResult> {
    // The tenant comes from the envelope, written by our own worker from the
    // verified request event. RLS still guards every statement: an event naming
    // a document of another tenant simply finds nothing.
    return this.db.run({ tenantId, userId: null }, async (tx) => {
      const recorded = await tx.processedEvent.createMany({
        data: [{ consumerName: CONSUMER_NAME, eventId, organizationId: tenantId }],
        skipDuplicates: true,
      });
      if (recorded.count === 0) return 'duplicate';

      const doc = await tx.document.findFirst({ where: { id: documentId } });
      // Deleted meanwhile, or from an older processing run (retry bumped the version).
      if (doc === null) return 'ignored';
      if (doc.deletedAt !== null || doc.version !== documentVersion) return 'ignored';

      const next = nextStatusAfter(doc.status, outcome);
      if (next === null) return 'ignored';

      await tx.document.update({
        where: { id: doc.id },
        data: {
          status: next,
          ...(outcome === 'completed' && {
            chunkCount: fields.chunkCount ?? null,
            pageCount: fields.pageCount ?? null,
            failureCode: null,
            failureReason: null,
          }),
          ...(outcome === 'failed' && {
            failureCode: fields.failureCode ?? 'UNKNOWN',
            failureReason: fields.failureReason ?? 'Processing failed.',
          }),
        },
      });
      if (outcome === 'completed' && fields.embedding !== undefined) {
        // Same transaction as the status change and the processed-event record, so a redelivered
        // event can never be metered twice. Attributed to whoever uploaded the file.
        await this.usage.record(
          tx,
          { organizationId: tenantId, userId: doc.uploadedById },
          [draft('embedding.document', fields.embedding.model, { input: fields.embedding.tokens })],
          { requestId: `${documentId}:${String(documentVersion)}`, messageId: null },
        );
      }
      if (next === DocumentStatus.READY || next === DocumentStatus.FAILED) {
        await this.audit.record(tx, tenantId, {
          action:
            next === DocumentStatus.READY
              ? 'document.ingestion_completed'
              : 'document.ingestion_failed',
          actorUserId: null,
          resourceType: 'document',
          resourceId: doc.id,
          metadata: {
            version: documentVersion,
            ...(fields.failureCode !== undefined && { code: fields.failureCode }),
          },
          meta: noRequest,
        });
      }
      return 'applied';
    });
  }
}

// Re-exported so the consumer and tests share one definition of "an event we understand".
export const handledEventTypes: readonly string[] = [
  EventType.IngestionStarted,
  EventType.IngestionCompleted,
  EventType.IngestionFailed,
];
