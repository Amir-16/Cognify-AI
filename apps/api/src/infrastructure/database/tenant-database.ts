import { Inject, Injectable } from '@nestjs/common';
import { type Prisma, type PrismaClient } from '../../generated/prisma/client';
import { APP_PRISMA } from './database.tokens';

/** A Prisma transaction. Every query in the app runs inside one. */
export type Tx = Prisma.TransactionClient;

/**
 * Who is asking. Row-Level Security policies read these two values.
 * - tenantId: the active organization, taken ONLY from a verified access token
 *   (or a verified invitation). Never from request input.
 * - userId: the authenticated user, or null before login.
 */
export interface DbContext {
  tenantId: string | null;
  userId: string | null;
}

export const ANONYMOUS: DbContext = { tenantId: null, userId: null };

/**
 * Sets the RLS context for the current transaction. `is_local = true` means
 * the values disappear at COMMIT/ROLLBACK, so a pooled connection never carries
 * one request's tenant into the next request.
 */
export async function setDbContext(tx: Tx, ctx: DbContext): Promise<void> {
  await tx.$executeRaw`SELECT set_config('app.tenant_id', ${ctx.tenantId ?? ''}, true),
                              set_config('app.user_id', ${ctx.userId ?? ''}, true)`;
}

/**
 * The only way application code reaches the database (as cog_app).
 *
 *   await db.run(ctx, async (tx) => tx.membership.findMany())
 *
 * The callback's queries share one transaction with the RLS context already
 * set, so the database itself filters rows to the tenant, even if a query
 * forgets a `where organizationId` clause.
 */
@Injectable()
export class TenantDatabase {
  constructor(@Inject(APP_PRISMA) private readonly prisma: PrismaClient) {}

  run<T>(ctx: DbContext, work: (tx: Tx) => Promise<T>): Promise<T> {
    return this.prisma.$transaction(
      async (tx) => {
        await setDbContext(tx, ctx);
        return work(tx);
      },
      { maxWait: 5_000, timeout: 10_000 },
    );
  }

  /** Cheap connectivity check for /health/ready. */
  async ping(): Promise<void> {
    await this.prisma.$queryRaw`SELECT 1`;
  }
}
