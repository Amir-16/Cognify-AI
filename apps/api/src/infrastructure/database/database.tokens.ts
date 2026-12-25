/** DI tokens, kept in their own file so modules and providers can import them without a cycle. */
/** Prisma client connected as cog_app (RLS always applies). */
export const APP_PRISMA = Symbol('APP_PRISMA');
/** Prisma client connected as cog_system (BYPASSRLS). Only SystemDatabase may use it. */
export const SYSTEM_PRISMA = Symbol('SYSTEM_PRISMA');
