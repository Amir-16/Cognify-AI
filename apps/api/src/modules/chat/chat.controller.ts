import { once } from 'node:events';
import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import { type Request, type Response } from 'express';
import { z } from 'zod';
import { type TenantAuthContext } from '../../common/http/auth-context';
import { requestMeta } from '../../common/http/request-meta';
import { RateLimit } from '../../common/rate-limit/rate-limit.decorator';
import { ZodValidationPipe } from '../../common/validation/zod-validation.pipe';
import { TenantAuth } from '../auth/decorators/current-auth.decorator';
import { RequirePermission } from '../auth/decorators/require-permission.decorator';
import { Permission } from '../rbac/permissions';
import { ChatService, type ChatTurn } from './chat.service';
import {
  type ConversationDetail,
  type ConversationPage,
  type ConversationView,
} from './chat.types';

const sendSchema = z.strictObject({
  content: z.string().trim().min(1).max(2000),
  documentIds: z.array(z.uuid()).min(1).max(50).optional(),
});
const listSchema = z.strictObject({
  cursor: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});
const idSchema = z.uuid();

const HEARTBEAT_MS = 15_000;

/** All routes need chat:use. Tenant and user come from the verified token only. */
@Controller('conversations')
export class ChatController {
  constructor(private readonly chat: ChatService) {}

  @Post()
  @RequirePermission(Permission.ChatUse)
  @RateLimit({ name: 'conversations-create', limit: 30, windowSeconds: 60 })
  create(@TenantAuth() auth: TenantAuthContext): Promise<ConversationView> {
    return this.chat.create(auth);
  }

  @Get()
  @RequirePermission(Permission.ChatUse)
  list(
    @TenantAuth() auth: TenantAuthContext,
    @Query(new ZodValidationPipe(listSchema)) query: z.infer<typeof listSchema>,
  ): Promise<ConversationPage> {
    return this.chat.list(auth, query);
  }

  @Get(':id')
  @RequirePermission(Permission.ChatUse)
  get(
    @TenantAuth() auth: TenantAuthContext,
    @Param('id', new ZodValidationPipe(idSchema)) id: string,
  ): Promise<ConversationDetail> {
    return this.chat.get(auth, id);
  }

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermission(Permission.ChatUse)
  remove(
    @TenantAuth() auth: TenantAuthContext,
    @Param('id', new ZodValidationPipe(idSchema)) id: string,
  ): Promise<void> {
    return this.chat.remove(auth, id);
  }

  /** Server-Sent Events. Closing the connection (the Stop button) cancels the answer. */
  @Post(':id/messages')
  @RequirePermission(Permission.ChatUse)
  @RateLimit({ name: 'chat-messages', limit: 20, windowSeconds: 60 })
  async send(
    @TenantAuth() auth: TenantAuthContext,
    @Param('id', new ZodValidationPipe(idSchema)) id: string,
    @Body(new ZodValidationPipe(sendSchema)) body: z.infer<typeof sendSchema>,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    // begin() may throw (404, 409, 422): that is a normal Problem Details response.
    const abort = watchDisconnect(res);
    const turn = await this.chat.sendMessage(auth, id, body, requestMeta(req).requestId ?? null);
    await streamTurn(turn, res, abort);
  }

  @Post(':id/messages/:messageId/retry')
  @RequirePermission(Permission.ChatUse)
  @RateLimit({ name: 'chat-messages', limit: 20, windowSeconds: 60 })
  async retry(
    @TenantAuth() auth: TenantAuthContext,
    @Param('id', new ZodValidationPipe(idSchema)) id: string,
    @Param('messageId', new ZodValidationPipe(idSchema)) messageId: string,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    const abort = watchDisconnect(res);
    const turn = await this.chat.retry(auth, id, messageId, requestMeta(req).requestId ?? null);
    await streamTurn(turn, res, abort);
  }
}

/**
 * Registered BEFORE the database work starts, so a client that leaves during it still aborts
 * the AI call (a 'close' event that already fired is never delivered to a late listener).
 */
function watchDisconnect(res: Response): AbortController {
  const abort = new AbortController();
  res.on('close', () => {
    abort.abort();
  });
  return abort;
}

async function streamTurn(turn: ChatTurn, res: Response, abort: AbortController): Promise<void> {
  res.status(200).set({
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no', // tell nginx-style proxies not to buffer
  });
  res.flushHeaders();

  // The browser pressed Stop (or left): abort the upstream call. The service still saves
  // whatever was produced as CANCELLED.
  const heartbeat = setInterval(() => {
    if (!res.writableEnded) res.write(': ping\n\n');
  }, HEARTBEAT_MS);

  try {
    for await (const event of turn.events(abort.signal)) {
      if (res.writableEnded || res.destroyed) break;
      const ok = res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      // Backpressure: a slow reader must not make us buffer the whole answer in memory.
      if (!ok && !res.destroyed) await once(res, 'drain', { signal: abort.signal }).catch(() => undefined);
    }
  } finally {
    clearInterval(heartbeat);
    if (!res.writableEnded) res.end();
  }
}
