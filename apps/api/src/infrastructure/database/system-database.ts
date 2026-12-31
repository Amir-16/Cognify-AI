import { Inject, Injectable, Logger } from '@nestjs/common';
import { type PrismaClient } from '../../generated/prisma/client';
import { SYSTEM_PRISMA } from './database.tokens';
import { type Tx } from './tenant-database';

/**
 * Every reason the system role may be used. Adding one is a security decision:
 * it needs a code review and an update to ADR 0007.
 */
export type SystemDbPurpose =
  /** Find an invitation by its token hash, before the invitee is a member. */
  | 'invitation.lookup'
  /** Write an audit event that belongs to no tenant (signup, login, token reuse). */
  | 'audit.system-event'
  /** Publish pending outbox rows of every tenant to Kafka, then mark or prune them. */
  | 'outbox.publish'
  /** Sum this month's usage per organization, to rebuild the Redis quota counters. */
  | 'usage.reconcile';

/**
 * Database access as cog_system, which BYPASSES Row-Level Security.
 * Deliberately narrow: callers must name a purpose, and every use is logged.
 */
@Injectable()
export class SystemDatabase {
  private readonly logger = new Logger(SystemDatabase.name);

  constructor(@Inject(SYSTEM_PRISMA) private readonly prisma: PrismaClient) {}

  run<T>(purpose: SystemDbPurpose, work: (tx: Tx) => Promise<T>): Promise<T> {
    this.logger.debug({ purpose }, 'System database access');
    return this.prisma.$transaction(work, { maxWait: 5_000, timeout: 10_000 });
  }
}
