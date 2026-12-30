import { z } from 'zod';

/** Treats an empty string (e.g. `S3_ENDPOINT=` in .env) as "not set". */
const emptyToUndefined = (value: unknown): unknown => (value === '' ? undefined : value);

const optionalString = z.preprocess(emptyToUndefined, z.string().min(1).optional());

/**
 * Every environment variable the API reads, validated once at startup.
 * If anything is missing or malformed the process refuses to start (fail fast),
 * instead of failing later on the first request that needs it.
 */
export const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
  API_PORT: z.coerce.number().int().min(1).max(65_535).default(4000),

  /** Connects as cog_app: RLS always applies. */
  DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
  /** Connects as cog_system (BYPASSRLS). Only for the audited paths in ADR 0007. */
  DATABASE_SYSTEM_URL: z.url({ protocol: /^postgres(ql)?$/ }),
  REDIS_URL: z.url({ protocol: /^rediss?$/ }),
  KAFKA_BROKERS: z
    .string()
    .transform((value) =>
      value
        .split(',')
        .map((broker) => broker.trim())
        .filter(Boolean),
    )
    .pipe(z.array(z.string()).min(1, 'at least one broker is required')),

  S3_ENDPOINT: z.preprocess(emptyToUndefined, z.url().optional()),
  /**
   * Address the BROWSER uses to reach object storage (presigned upload URLs).
   * Differs from S3_ENDPOINT when the API reaches storage over a Docker network
   * name (http://storage:9000) that the browser can't resolve.
   */
  S3_PUBLIC_ENDPOINT: z.preprocess(emptyToUndefined, z.url().optional()),
  S3_REGION: z.string().min(1).default('us-east-1'),
  S3_BUCKET: z.string().min(3),
  S3_ACCESS_KEY_ID: optionalString,
  S3_SECRET_ACCESS_KEY: optionalString,
  S3_FORCE_PATH_STYLE: z.stringbool().default(false),

  /** Largest accepted upload. Enforced in the signed URL and re-checked on confirm. */
  MAX_UPLOAD_BYTES: z.coerce.number().int().min(1024).max(100_000_000).default(26_214_400),
  /** Presigned upload URLs are short-lived: long enough to upload, short enough to be useless if leaked. */
  UPLOAD_URL_TTL_SECONDS: z.coerce.number().int().min(30).max(3600).default(300),

  /** Outbox publisher and Kafka consumers. Integration tests switch them off. */
  BACKGROUND_WORKERS_ENABLED: z.stringbool().default(true),
  OUTBOX_POLL_INTERVAL_MS: z.coerce.number().int().min(50).max(60_000).default(1000),
  OUTBOX_BATCH_SIZE: z.coerce.number().int().min(1).max(500).default(50),

  /** Internal base URL of the Python AI service (never exposed publicly). */
  AI_API_URL: z.url().default('http://localhost:8000'),
  /** HMAC key for the 60-second tokens this API sends to the AI service. Same value on both sides. */
  INTERNAL_JWT_SECRET: z.string().min(32, 'must be at least 32 characters'),
  /** Hard stop for one AI call (retrieval + LLM). The AI service has its own, shorter limits. */
  AI_REQUEST_TIMEOUT_MS: z.coerce.number().int().min(1000).max(120_000).default(45_000),

  /**
   * Plan quotas (questions, tokens, documents, storage). The switch exists for emergencies and
   * local experiments; metering keeps recording either way.
   */
  QUOTAS_ENABLED: z.stringbool().default(true),
  /** How often Redis quota counters are rebuilt from Postgres (the source of truth). Default 24 h. */
  USAGE_RECONCILE_INTERVAL_MS: z.coerce
    .number()
    .int()
    .min(60_000)
    .max(604_800_000)
    .default(86_400_000),

  HEALTH_CHECK_TIMEOUT_MS: z.coerce.number().int().positive().default(2000),

  /** Public URL of the web app, used to build invitation links. */
  APP_URL: z.url().default('http://localhost:3000'),
  /** Express "trust proxy": which hops may set X-Forwarded-For (the web BFF). */
  TRUST_PROXY: z.string().min(1).default('loopback, linklocal, uniquelocal'),

  /** HMAC key for access tokens. At least 32 characters of real randomness. */
  JWT_ACCESS_SECRET: z.string().min(32, 'must be at least 32 characters'),
  JWT_ACCESS_TTL_SECONDS: z.coerce.number().int().min(60).max(3600).default(900),
  REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().min(1).max(90).default(30),
  /** A just-rotated refresh token presented again within this window is not treated as theft (parallel tabs). */
  REFRESH_REUSE_GRACE_SECONDS: z.coerce.number().int().min(0).max(60).default(10),
  INVITATION_TTL_DAYS: z.coerce.number().int().min(1).max(30).default(7),
  /** Secure cookies need HTTPS. Defaults to on in production. */
  COOKIE_SECURE: z.preprocess(emptyToUndefined, z.stringbool().optional()),
});

export type Env = z.infer<typeof envSchema>;

export interface AppConfig {
  nodeEnv: Env['NODE_ENV'];
  logLevel: Env['LOG_LEVEL'];
  port: number;
  database: { url: string; systemUrl: string };
  redis: { url: string };
  kafka: { clientId: string; brokers: string[] };
  storage: {
    endpoint: string | undefined;
    /** Browser-facing endpoint for presigned URLs; falls back to `endpoint`. */
    publicEndpoint: string | undefined;
    region: string;
    bucket: string;
    forcePathStyle: boolean;
    credentials: { accessKeyId: string; secretAccessKey: string } | undefined;
  };
  uploads: { maxBytes: number; urlTtlSeconds: number };
  workers: { enabled: boolean; outboxPollIntervalMs: number; outboxBatchSize: number };
  ai: { baseUrl: string; internalJwtSecret: string; requestTimeoutMs: number };
  usage: { quotasEnabled: boolean; reconcileIntervalMs: number };
  health: { timeoutMs: number };
  appUrl: string;
  trustProxy: string;
  auth: {
    accessTokenSecret: string;
    accessTokenTtlSeconds: number;
    refreshTokenTtlDays: number;
    refreshReuseGraceSeconds: number;
    invitationTtlDays: number;
    cookieSecure: boolean;
  };
}

export class ConfigValidationError extends Error {
  constructor(issues: string[]) {
    super(`Invalid environment configuration:\n  - ${issues.join('\n  - ')}`);
    this.name = 'ConfigValidationError';
  }
}

/**
 * Parses raw environment variables into a typed config object.
 * Error messages name the variable and the problem, never its value,
 * so secrets cannot end up in logs.
 */
export function loadConfig(env: NodeJS.ProcessEnv): AppConfig {
  const result = envSchema.safeParse(env);
  if (!result.success) {
    throw new ConfigValidationError(
      result.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`),
    );
  }
  const e = result.data;

  const hasKeyId = e.S3_ACCESS_KEY_ID !== undefined;
  const hasSecret = e.S3_SECRET_ACCESS_KEY !== undefined;
  if (hasKeyId !== hasSecret) {
    throw new ConfigValidationError([
      'S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY must be set together (or both left empty to use the default AWS credential chain)',
    ]);
  }

  return {
    nodeEnv: e.NODE_ENV,
    logLevel: e.LOG_LEVEL,
    port: e.API_PORT,
    database: { url: e.DATABASE_URL, systemUrl: e.DATABASE_SYSTEM_URL },
    redis: { url: e.REDIS_URL },
    kafka: { clientId: 'cognify-api', brokers: e.KAFKA_BROKERS },
    storage: {
      endpoint: e.S3_ENDPOINT,
      publicEndpoint: e.S3_PUBLIC_ENDPOINT ?? e.S3_ENDPOINT,
      region: e.S3_REGION,
      bucket: e.S3_BUCKET,
      forcePathStyle: e.S3_FORCE_PATH_STYLE,
      credentials:
        e.S3_ACCESS_KEY_ID !== undefined && e.S3_SECRET_ACCESS_KEY !== undefined
          ? { accessKeyId: e.S3_ACCESS_KEY_ID, secretAccessKey: e.S3_SECRET_ACCESS_KEY }
          : undefined,
    },
    uploads: { maxBytes: e.MAX_UPLOAD_BYTES, urlTtlSeconds: e.UPLOAD_URL_TTL_SECONDS },
    workers: {
      enabled: e.BACKGROUND_WORKERS_ENABLED,
      outboxPollIntervalMs: e.OUTBOX_POLL_INTERVAL_MS,
      outboxBatchSize: e.OUTBOX_BATCH_SIZE,
    },
    ai: {
      baseUrl: e.AI_API_URL.replace(/\/+$/, ''),
      internalJwtSecret: e.INTERNAL_JWT_SECRET,
      requestTimeoutMs: e.AI_REQUEST_TIMEOUT_MS,
    },
    usage: {
      quotasEnabled: e.QUOTAS_ENABLED,
      reconcileIntervalMs: e.USAGE_RECONCILE_INTERVAL_MS,
    },
    health: { timeoutMs: e.HEALTH_CHECK_TIMEOUT_MS },
    appUrl: e.APP_URL.replace(/\/+$/, ''),
    trustProxy: e.TRUST_PROXY,
    auth: {
      accessTokenSecret: e.JWT_ACCESS_SECRET,
      accessTokenTtlSeconds: e.JWT_ACCESS_TTL_SECONDS,
      refreshTokenTtlDays: e.REFRESH_TOKEN_TTL_DAYS,
      refreshReuseGraceSeconds: e.REFRESH_REUSE_GRACE_SECONDS,
      invitationTtlDays: e.INVITATION_TTL_DAYS,
      cookieSecure: e.COOKIE_SECURE ?? e.NODE_ENV === 'production',
    },
  };
}
