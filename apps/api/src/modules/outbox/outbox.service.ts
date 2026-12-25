import { Injectable } from '@nestjs/common';
import { type Prisma } from '../../generated/prisma/client';
import { uuidv7 } from '../../common/ids/uuid-v7';
import { type Tx } from '../../infrastructure/database/tenant-database';
import { type EventEnvelope, type EventType, type Topic } from './events';

export interface OutboxInput {
  tenantId: string;
  topic: Topic;
  eventType: EventType;
  aggregateType: string;
  /** Also the Kafka message key, so all events of one aggregate stay ordered. */
  aggregateId: string;
  payload: Prisma.InputJsonObject;
  correlationId: string | null | undefined;
}

/**
 * The write half of the transactional outbox (ADR 0004).
 *
 * Call it with the SAME transaction that changes the business data. Either
 * both commit or neither does, so an event can never be lost (state changed,
 * no event) or invented (event sent, state rolled back). OutboxPublisher
 * delivers the rows to Kafka afterwards, at least once.
 */
@Injectable()
export class OutboxService {
  async enqueue(tx: Tx, input: OutboxInput): Promise<string> {
    // The row id doubles as the event id: stable across redeliveries, so
    // consumers can deduplicate on it.
    const id = uuidv7();
    const envelope: EventEnvelope<Prisma.InputJsonObject> = {
      eventId: id,
      eventType: input.eventType,
      version: 1,
      occurredAt: new Date().toISOString(),
      tenantId: input.tenantId,
      correlationId: input.correlationId ?? id,
      payload: input.payload,
    };
    await tx.outboxEvent.create({
      data: {
        id,
        organizationId: input.tenantId,
        aggregateType: input.aggregateType,
        aggregateId: input.aggregateId,
        eventType: input.eventType,
        topic: input.topic,
        payload: envelope,
      },
    });
    return id;
  }
}
