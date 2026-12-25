import { HttpStatus, Injectable } from '@nestjs/common';
import { Prisma } from '../../generated/prisma/client';
import { type MemberRole } from '../../generated/prisma/enums';
import { type AuthContext } from '../../common/http/auth-context';
import { AppError } from '../../common/http/app-error';
import { uuidv7 } from '../../common/ids/uuid-v7';
import { type RequestMeta } from '../../common/http/request-meta';
import {
  ANONYMOUS,
  TenantDatabase,
  setDbContext,
} from '../../infrastructure/database/tenant-database';
import { AuditService } from '../audit/audit.service';
import { OrganizationsService } from '../organizations/organizations.service';
import { AccessTokenService } from './access-token.service';
import { type LoginBody, type SignupBody } from './dto/auth.dto';
import { LoginThrottle } from './login-throttle';
import { PasswordService } from './password.service';
import { RefreshTokenService } from './refresh-token.service';

export interface OrganizationMembershipView {
  id: string;
  name: string;
  slug: string;
  role: MemberRole;
}

/** What the web app needs to render: who am I, where am I, where else can I go. */
export interface SessionView {
  user: { id: string; email: string; fullName: string };
  activeOrganization: OrganizationMembershipView | null;
  organizations: OrganizationMembershipView[];
}

export interface IssuedSession {
  accessToken: string;
  refreshToken: string;
  view: SessionView;
}

const invalidCredentials = (): AppError =>
  new AppError(HttpStatus.UNAUTHORIZED, 'INVALID_CREDENTIALS', 'Incorrect email or password.');

@Injectable()
export class AuthService {
  constructor(
    private readonly db: TenantDatabase,
    private readonly passwords: PasswordService,
    private readonly accessTokens: AccessTokenService,
    private readonly refreshTokens: RefreshTokenService,
    private readonly throttle: LoginThrottle,
    private readonly organizations: OrganizationsService,
    private readonly audit: AuditService,
  ) {}

  /** Creates the user and (optionally) their first organization in one transaction. */
  async signup(body: SignupBody, meta: RequestMeta): Promise<IssuedSession> {
    const passwordHash = await this.passwords.hash(body.password);
    const organizationId = body.organizationName === undefined ? null : uuidv7();

    let created: { userId: string; refreshToken: string };
    try {
      created = await this.db.run(ANONYMOUS, async (tx) => {
        const user = await tx.user.create({
          data: { email: body.email, passwordHash, fullName: body.fullName },
          select: { id: true },
        });
        if (organizationId !== null && body.organizationName !== undefined) {
          await this.organizations.createInTx(tx, {
            organizationId,
            userId: user.id,
            name: body.organizationName,
            meta,
          });
        }
        await setDbContext(tx, { tenantId: null, userId: user.id });
        const { refreshToken } = await this.refreshTokens.issue(tx, {
          userId: user.id,
          organizationId,
          meta,
        });
        return { userId: user.id, refreshToken };
      });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        // Revealing that an email is registered is unavoidable at signup
        // (until email verification lands); the per-IP limit slows harvesting.
        throw new AppError(
          HttpStatus.CONFLICT,
          'EMAIL_TAKEN',
          'An account with this email already exists.',
        );
      }
      throw err;
    }

    await this.audit.recordSystem({
      action: 'auth.signup',
      actorUserId: created.userId,
      resourceType: 'user',
      resourceId: created.userId,
      meta,
    });
    return this.finish(created.userId, organizationId, created.refreshToken);
  }

  async login(body: LoginBody, meta: RequestMeta): Promise<IssuedSession> {
    await this.throttle.assertNotLocked(body.email);

    const user = await this.db.run(ANONYMOUS, (tx) =>
      tx.user.findUnique({
        where: { email: body.email },
        select: { id: true, passwordHash: true, status: true },
      }),
    );
    // Always run Argon2, even for unknown emails, so timing reveals nothing.
    const passwordOk = await this.passwords.verifyOrDummy(
      user?.passwordHash ?? null,
      body.password,
    );
    if (!user || !passwordOk || user.status !== 'ACTIVE') {
      await this.throttle.recordFailure(body.email);
      await this.audit.recordSystem({
        action: 'auth.login_failed',
        actorUserId: user?.id ?? null,
        meta,
      });
      throw invalidCredentials();
    }
    await this.throttle.recordSuccess(body.email);

    const { organizationId, refreshToken } = await this.db.run(
      { tenantId: null, userId: user.id },
      async (tx) => {
        // Default to the oldest membership; the user can switch later.
        const first = await tx.membership.findFirst({
          where: { userId: user.id, organization: { deletedAt: null } },
          orderBy: { createdAt: 'asc' },
          select: { organizationId: true },
        });
        const orgId = first?.organizationId ?? null;
        const issued = await this.refreshTokens.issue(tx, {
          userId: user.id,
          organizationId: orgId,
          meta,
        });
        return { organizationId: orgId, refreshToken: issued.refreshToken };
      },
    );

    await this.audit.recordSystem({ action: 'auth.login', actorUserId: user.id, meta });
    return this.finish(user.id, organizationId, refreshToken);
  }

  /** New access + refresh token. The role is re-read from the database, never copied. */
  async refresh(rawRefreshToken: string, meta: RequestMeta): Promise<IssuedSession> {
    const rotated = await this.refreshTokens.rotate(rawRefreshToken, meta);
    return this.finish(rotated.userId, rotated.organizationId, rotated.refreshToken);
  }

  async switchOrganization(
    auth: AuthContext,
    organizationId: string,
    rawRefreshToken: string,
    meta: RequestMeta,
  ): Promise<IssuedSession> {
    const membership = await this.db.run({ tenantId: organizationId, userId: auth.userId }, (tx) =>
      tx.membership.findFirst({
        where: { organizationId, userId: auth.userId, organization: { deletedAt: null } },
        select: { id: true },
      }),
    );
    if (!membership) {
      // Same answer whether the organization exists or not.
      throw new AppError(
        HttpStatus.FORBIDDEN,
        'NOT_A_MEMBER',
        'You are not a member of this organization.',
      );
    }
    const rotated = await this.refreshTokens.rotate(rawRefreshToken, meta, { organizationId });
    if (rotated.userId !== auth.userId) {
      // Access and refresh cookies belong to different users: refuse to mix them.
      throw new AppError(HttpStatus.UNAUTHORIZED, 'SESSION_MISMATCH', 'Sign in again.');
    }
    await this.db.run({ tenantId: organizationId, userId: auth.userId }, (tx) =>
      this.audit.record(tx, organizationId, {
        action: 'auth.organization_switched',
        actorUserId: auth.userId,
        resourceType: 'organization',
        resourceId: organizationId,
        meta,
      }),
    );
    return this.finish(auth.userId, organizationId, rotated.refreshToken);
  }

  async logout(rawRefreshToken: string | undefined, meta: RequestMeta): Promise<void> {
    if (rawRefreshToken === undefined) return;
    const userId = await this.refreshTokens.revokeByToken(rawRefreshToken);
    if (userId !== null) {
      await this.audit.recordSystem({ action: 'auth.logout', actorUserId: userId, meta });
    }
  }

  async me(auth: AuthContext): Promise<SessionView> {
    return this.view(auth.userId, auth.tenantId);
  }

  /** Builds the session view and signs an access token for it. */
  private async finish(
    userId: string,
    requestedOrganizationId: string | null,
    refreshToken: string,
  ): Promise<IssuedSession> {
    const view = await this.view(userId, requestedOrganizationId);
    const accessToken = await this.accessTokens.sign({
      userId,
      tenantId: view.activeOrganization?.id ?? null,
      role: view.activeOrganization?.role ?? null,
    });
    return { accessToken, refreshToken, view };
  }

  /**
   * The active organization only counts if the membership still exists:
   * a removed member's next refresh drops them out of the organization.
   */
  private async view(userId: string, requestedOrganizationId: string | null): Promise<SessionView> {
    const user = await this.db.run({ tenantId: null, userId }, (tx) =>
      tx.user.findUnique({
        where: { id: userId },
        select: {
          id: true,
          email: true,
          fullName: true,
          memberships: {
            where: { organization: { deletedAt: null } },
            orderBy: { createdAt: 'asc' },
            select: { role: true, organization: { select: { id: true, name: true, slug: true } } },
          },
        },
      }),
    );
    if (!user)
      throw new AppError(HttpStatus.UNAUTHORIZED, 'UNAUTHENTICATED', 'Sign in to continue.');

    const organizations = user.memberships.map((m) => ({ ...m.organization, role: m.role }));
    return {
      user: { id: user.id, email: user.email, fullName: user.fullName },
      activeOrganization: organizations.find((o) => o.id === requestedOrganizationId) ?? null,
      organizations,
    };
  }
}
