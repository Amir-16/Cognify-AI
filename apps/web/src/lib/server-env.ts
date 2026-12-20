import { z } from 'zod';

/**
 * Server-side environment for the web app. Never import this from a client
 * component: these values must not be bundled into browser JavaScript.
 */
const serverEnvSchema = z.object({
  /** How the Next.js server reaches the API (Docker network name in containers). */
  API_INTERNAL_URL: z.url().default('http://localhost:4000'),
});

export type ServerEnv = z.infer<typeof serverEnvSchema>;

export function getServerEnv(env: NodeJS.ProcessEnv = process.env): ServerEnv {
  return serverEnvSchema.parse(env);
}
