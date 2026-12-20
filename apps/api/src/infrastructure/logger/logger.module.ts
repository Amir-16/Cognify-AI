import { Module } from '@nestjs/common';
import { LoggerModule as PinoLoggerModule } from 'nestjs-pino';
import { APP_CONFIG } from '../../config/config.module';
import { type AppConfig } from '../../config/env';
import { REQUEST_ID_HEADER, resolveRequestId } from './request-id';

/**
 * Structured JSON logging (pino). Every request gets a `requestId`, echoed
 * back in the `X-Request-Id` response header and attached to each log line.
 */
@Module({
  imports: [
    PinoLoggerModule.forRootAsync({
      inject: [APP_CONFIG],
      useFactory: (config: AppConfig) => ({
        pinoHttp: {
          level: config.logLevel,
          customAttributeKeys: { reqId: 'requestId' },
          genReqId: (req, res) => {
            const id = resolveRequestId(req.headers[REQUEST_ID_HEADER]);
            res.setHeader(REQUEST_ID_HEADER, id);
            return id;
          },
          // Never log credentials.
          redact: {
            paths: ['req.headers.authorization', 'req.headers.cookie', 'res.headers["set-cookie"]'],
            censor: '[REDACTED]',
          },
          // Health probes run every few seconds; logging them is noise.
          autoLogging: { ignore: (req) => req.url?.startsWith('/health') ?? false },
          ...(config.nodeEnv === 'development'
            ? { transport: { target: 'pino-pretty', options: { singleLine: true } } }
            : {}),
        },
      }),
    }),
  ],
})
export class LoggerModule {}
