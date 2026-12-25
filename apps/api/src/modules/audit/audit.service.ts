import { Injectable } from '@nestjs/common';
import { type Prisma } from '../../generated/prisma/client';
import { type RequestMeta } from '../../common/http/request-meta';
import { SystemDatabase } from '../../infrastructure/database/system-database';
import { type Tx } from '../../infrastructure/database/tenant-database';

/** Dotted, past-tense names: what happened, not what was attempted. */
export type AuditAction =
  | 'auth.signup'
  | 'auth.login'
  | 'auth.login_failed'
  | 'auth.logout'
  | 'auth.refresh_reuse_detected'
  | 'auth.organization_switched'
  | 'organization.created'
  | 'member.added'
  | 'member.role_changed'
  | 'member.removed'
  | 'invitation.created'
  | 'invitation.revoked'
  | 'invitation.accepted'
  | 'document.upload_requested'
  | 'document.queued'
  | 'document.retry_requested'
  | 'document.deleted'
  | 'document.ingestion_completed'
  | 'document.ingestion_failed';

export interface AuditEvent {
  action: AuditAction;
  actorUserId: string | null;
  resourceType?: string;
  resourceId?: string;
  /** Ids and enums only. Never emails, passwords, tokens or document content. */
  metadata?: Prisma.InputJsonObject;
  meta: RequestMeta;
}

/**
 * Append-only security log. The app roles have INSERT and SELECT on
 * audit_logs but no UPDATE or DELETE (see the tenant_isolation migration),
 * so even a compromised API process can't rewrite history.
 */
@Injectable()
export class AuditService {
  constructor(private readonly systemDb: SystemDatabase) {}

  /**
   * Tenant event, written inside the caller's transaction: it commits or rolls
   * back together with the change it describes. RLS rejects the row unless
   * organizationId is the transaction's tenant.
   */
  async record(tx: Tx, organizationId: string, event: AuditEvent): Promise<void> {
    await tx.auditLog.create({ data: toRow(organizationId, event) });
  }

  /** Event outside any tenant (signup, login, token theft), via the audited system role. */
  async recordSystem(event: AuditEvent): Promise<void> {
    await this.systemDb.run('audit.system-event', (tx) =>
      tx.auditLog.create({ data: toRow(null, event) }),
    );
  }
}

function toRow(organizationId: string | null, event: AuditEvent): Prisma.AuditLogCreateInput {
  return {
    organizationId,
    actorUserId: event.actorUserId,
    action: event.action,
    resourceType: event.resourceType ?? null,
    resourceId: event.resourceId ?? null,
    metadata: event.metadata ?? {},
    ip: event.meta.ip,
    userAgent: event.meta.userAgent,
  };
}
