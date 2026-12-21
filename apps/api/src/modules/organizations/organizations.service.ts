import { Injectable } from '@nestjs/common';
import { MemberRole } from '../../generated/prisma/enums';
import { uuidv7 } from '../../common/ids/uuid-v7';
import { type RequestMeta } from '../../common/http/request-meta';
import {
  TenantDatabase,
  setDbContext,
  type Tx,
} from '../../infrastructure/database/tenant-database';
import { AuditService } from '../audit/audit.service';
import { slugify } from './slug';

export interface OrganizationSummary {
  id: string;
  name: string;
  slug: string;
}

@Injectable()
export class OrganizationsService {
  constructor(
    private readonly db: TenantDatabase,
    private readonly audit: AuditService,
  ) {}

  /** Creates an organization with `userId` as its first OWNER. */
  create(userId: string, name: string, meta: RequestMeta): Promise<OrganizationSummary> {
    const organizationId = uuidv7();
    return this.db.run({ tenantId: organizationId, userId }, (tx) =>
      this.createInTx(tx, { organizationId, userId, name, meta }),
    );
  }

  /**
   * Inside an existing transaction (signup creates the user and the
   * organization atomically). Sets the RLS context to the new organization:
   * the INSERT policies only accept rows for the current tenant.
   */
  async createInTx(
    tx: Tx,
    input: { organizationId: string; userId: string; name: string; meta: RequestMeta },
  ): Promise<OrganizationSummary> {
    const { organizationId, userId, name, meta } = input;
    await setDbContext(tx, { tenantId: organizationId, userId });
    const organization = await tx.organization.create({
      data: { id: organizationId, name, slug: slugify(name) },
      select: { id: true, name: true, slug: true },
    });
    await tx.membership.create({ data: { organizationId, userId, role: MemberRole.OWNER } });
    await this.audit.record(tx, organizationId, {
      action: 'organization.created',
      actorUserId: userId,
      resourceType: 'organization',
      resourceId: organizationId,
      meta,
    });
    return organization;
  }

  get(organizationId: string, userId: string): Promise<OrganizationSummary | null> {
    return this.db.run({ tenantId: organizationId, userId }, (tx) =>
      tx.organization.findFirst({
        where: { id: organizationId, deletedAt: null },
        select: { id: true, name: true, slug: true },
      }),
    );
  }
}
