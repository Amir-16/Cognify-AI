import { ConfigValidationError, loadConfig } from './env';

const validEnv: NodeJS.ProcessEnv = {
  DATABASE_URL: 'postgresql://cog_app:secret@localhost:5432/cognify',
  DATABASE_SYSTEM_URL: 'postgresql://cog_system:secret@localhost:5432/cognify',
  JWT_ACCESS_SECRET: 'x'.repeat(48),
  INTERNAL_JWT_SECRET: 'y'.repeat(48),
  REDIS_URL: 'redis://:secret@localhost:6379',
  KAFKA_BROKERS: 'localhost:9092, kafka:19092',
  S3_ENDPOINT: 'http://localhost:9000',
  S3_BUCKET: 'cognify-documents',
  S3_ACCESS_KEY_ID: 'key',
  S3_SECRET_ACCESS_KEY: 'secret',
  S3_FORCE_PATH_STYLE: 'true',
};

describe('loadConfig', () => {
  it('parses a valid environment and applies defaults', () => {
    const config = loadConfig(validEnv);

    expect(config.port).toBe(4000);
    expect(config.nodeEnv).toBe('development');
    expect(config.kafka.brokers).toEqual(['localhost:9092', 'kafka:19092']);
    expect(config.storage.forcePathStyle).toBe(true);
    expect(config.storage.credentials).toEqual({ accessKeyId: 'key', secretAccessKey: 'secret' });
  });

  it('treats an empty S3 endpoint and empty keys as unset (AWS default chain)', () => {
    const config = loadConfig({
      ...validEnv,
      S3_ENDPOINT: '',
      S3_ACCESS_KEY_ID: '',
      S3_SECRET_ACCESS_KEY: '',
    });

    expect(config.storage.endpoint).toBeUndefined();
    expect(config.storage.credentials).toBeUndefined();
  });

  it('fails fast and names every invalid variable', () => {
    const { DATABASE_URL: _omit, ...withoutDb } = validEnv;

    expect(() => loadConfig({ ...withoutDb, REDIS_URL: 'http://nope' })).toThrow(
      /DATABASE_URL[\s\S]*REDIS_URL/,
    );
  });

  it('never includes secret values in the error message', () => {
    const run = () => loadConfig({ ...validEnv, DATABASE_URL: 'mysql://user:topsecret@db/x' });

    expect(run).toThrow(ConfigValidationError);
    expect(run).not.toThrow(/topsecret/);
  });

  it('defaults secure cookies to production only', () => {
    expect(loadConfig(validEnv).auth.cookieSecure).toBe(false);
    expect(loadConfig({ ...validEnv, NODE_ENV: 'production' }).auth.cookieSecure).toBe(true);
    expect(
      loadConfig({ ...validEnv, NODE_ENV: 'production', COOKIE_SECURE: 'false' }).auth.cookieSecure,
    ).toBe(false);
  });

  it('rejects a short JWT secret', () => {
    expect(() => loadConfig({ ...validEnv, JWT_ACCESS_SECRET: 'short' })).toThrow(
      /JWT_ACCESS_SECRET/,
    );
  });

  it('rejects an S3 key id without its secret', () => {
    expect(() => loadConfig({ ...validEnv, S3_SECRET_ACCESS_KEY: '' })).toThrow(
      /must be set together/,
    );
  });
});
