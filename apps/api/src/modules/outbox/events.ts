import { z } from 'zod';

/**
 * Event contracts shared with the Python worker (guidelines §4.2).
 * The Python side mirrors these in apps/ai/.../domain/events.py; both are
 * tested against the same fixtures in packages/contracts/fixtures.
 */
export const Topic = {
  IngestionRequested: 'document.ingestion.requested.v1',
  IngestionStarted: 'document.ingestion.started.v1',
  IngestionCompleted: 'document.ingestion.completed.v1',
  IngestionFailed: 'document.ingestion.failed.v1',
  DocumentDeleted: 'document.deleted.v1',
} as const;
export type Topic = (typeof Topic)[keyof typeof Topic];

export const EventType = {
  IngestionRequested: 'document.ingestion.requested',
  IngestionStarted: 'document.ingestion.started',
  IngestionCompleted: 'document.ingestion.completed',
  IngestionFailed: 'document.ingestion.failed',
  DocumentDeleted: 'document.deleted',
} as const;
export type EventType = (typeof EventType)[keyof typeof EventType];

/** Every event, in every topic, is wrapped in this envelope. */
export const envelopeSchema = z.object({
  eventId: z.uuid(),
  eventType: z.string().min(1),
  version: z.number().int().min(1),
  occurredAt: z.iso.datetime(),
  /** The tenant. Set by the producing service from verified data, never from user input. */
  tenantId: z.uuid(),
  correlationId: z.string().min(1).max(128),
  payload: z.unknown(),
});
export type EventEnvelope<P = unknown> = Omit<z.infer<typeof envelopeSchema>, 'payload'> & {
  payload: P;
};

export const ingestionRequestedPayload = z.object({
  documentId: z.uuid(),
  documentVersion: z.number().int().min(1),
  storageKey: z.string().min(1),
  filename: z.string().min(1),
  mimeType: z.string().min(1),
  sizeBytes: z.number().int().min(1),
  checksumSha256: z.string().regex(/^[0-9a-f]{64}$/),
});
export type IngestionRequestedPayload = z.infer<typeof ingestionRequestedPayload>;

export const ingestionStartedPayload = z.object({
  documentId: z.uuid(),
  documentVersion: z.number().int().min(1),
});

export const ingestionCompletedPayload = z.object({
  documentId: z.uuid(),
  documentVersion: z.number().int().min(1),
  chunkCount: z.number().int().min(0),
  pageCount: z.number().int().min(0).nullable(),
  embeddingModel: z.string().min(1),
  /** Tokens embedded, counted by the worker, for usage metering. Optional: older events lack it. */
  embeddingTokens: z.number().int().min(0).optional(),
});

export const ingestionFailedPayload = z.object({
  documentId: z.uuid(),
  documentVersion: z.number().int().min(1),
  /** Stable machine code, e.g. UNSUPPORTED_TYPE, CORRUPT_FILE, NO_EXTRACTABLE_TEXT. */
  code: z.string().min(1).max(64),
  /** A sentence that is safe to show the user. Never a raw parser error. */
  reason: z.string().min(1).max(500),
});

export const documentDeletedPayload = z.object({
  documentId: z.uuid(),
  storageKey: z.string().min(1),
});
