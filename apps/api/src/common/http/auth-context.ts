import { type MemberRole } from '../../generated/prisma/enums';

/** The verified identity of the caller, attached to the request by AuthGuard. */
export interface AuthContext {
  userId: string;
  /** Active organization from the access token, or null if the user has none. */
  tenantId: string | null;
  /** Role in the active organization (fresh from the DB when a route asks for it). */
  role: MemberRole | null;
  /** Access token id (jti), for log correlation. */
  tokenId: string;
}

/** An AuthContext with an active organization. */
export interface TenantAuthContext extends AuthContext {
  tenantId: string;
  role: MemberRole;
}

// Adds `req.auth` to Express's Request type (the documented extension point).
declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      auth?: AuthContext;
    }
  }
}
