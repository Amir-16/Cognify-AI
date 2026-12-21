# 0007. Cookie sessions, rotating refresh tokens and a same-origin web proxy

- **Status:** Accepted
- **Date:** 2026-12-21
- **Phase:** 1

## Context

Phase 1 needs browser authentication for a multi-tenant app. The guidelines (§7.1) fix the token design. This ADR records the choices that were left open: how the browser holds tokens, and how it reaches the API.

## Decision

- **Tokens live in httpOnly cookies**, not `localStorage`. Access JWT (15 min, `sub`, `tid`, `role`, `jti`) is sent on every request. The refresh token is opaque, stored hashed, rotates on every use and is only sent to `/api/v1/auth` (`SameSite=Strict`).
- **CSRF:** `SameSite=Lax` plus a double-submit token (`cog_csrf` cookie echoed in `X-CSRF-Token`) on every non-GET request, including login and signup.
- **The browser only talks to the Next.js origin.** A catch-all route handler (`apps/web/src/app/api/v1/[...path]/route.ts`) proxies `/api/v1/*` to the API at runtime (`API_INTERNAL_URL`). Cookies are first-party and there is no CORS configuration. The API is not exposed to browsers.
- **Refresh in the client:** on a 401 the client calls `/auth/refresh` once (single-flight, because parallel refreshes would trip reuse detection) and retries.
- **Invitation tokens travel in the URL fragment** (`/invite#token=…`), so they never reach server logs, proxies or `Referer` headers.

## Alternatives considered

| Option                                                     | Why not                                                                                                        |
| ---------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| JWT in `localStorage` + `Authorization` header             | Any XSS bug steals the session; no CSRF problem, but a worse failure mode                                      |
| Browser calls the API directly (CORS + cross-site cookies) | `SameSite` cookies break across origins; more attack surface and configuration                                 |
| Next.js `rewrites()` instead of a route handler            | Destinations are fixed at build time in a standalone build, so one image could not run in several environments |
| Server-side sessions (session ID in Redis)                 | Simpler revocation, but every request needs Redis and it duplicates the refresh-token table we already need    |

## Consequences

- The proxy is a small piece of security-relevant code: it forwards an allowlist of request headers and only the last `X-Forwarded-For` entry, so clients cannot spoof the IP used by rate limiting and the audit log.
- Extra network hop per request (web → API). Acceptable now; revisit with load tests in Phase 8.
- Streaming chat (Phase 4) must pass through this proxy without buffering. The handler already returns the upstream body as a stream.
- Role changes take effect within one access-token lifetime; sensitive actions re-check the role in the DB (`fresh: true`).
