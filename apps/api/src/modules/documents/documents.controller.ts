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
} from '@nestjs/common';
import { type Request } from 'express';
import { z } from 'zod';
import { DocumentStatus } from '../../generated/prisma/enums';
import { type TenantAuthContext } from '../../common/http/auth-context';
import { requestMeta } from '../../common/http/request-meta';
import { RateLimit } from '../../common/rate-limit/rate-limit.decorator';
import { ZodValidationPipe } from '../../common/validation/zod-validation.pipe';
import { TenantAuth } from '../auth/decorators/current-auth.decorator';
import { RequirePermission } from '../auth/decorators/require-permission.decorator';
import { Permission } from '../rbac/permissions';
import {
  type DocumentPage,
  type DocumentView,
  DocumentsService,
  type UploadTicket,
} from './documents.service';

const createUploadSchema = z.strictObject({
  filename: z.string().min(1).max(1024),
  mimeType: z.string().min(1).max(255),
  sizeBytes: z.number().int().min(1),
  checksumSha256: z
    .string()
    .regex(/^[0-9a-fA-F]{64}$/, 'must be a 64-character hex SHA-256')
    .transform((v) => v.toLowerCase()),
});

const listQuerySchema = z.strictObject({
  cursor: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
  status: z.enum(DocumentStatus).optional(),
});

const idParam = new ZodValidationPipe(z.uuid());

/** Tenant, user and role come from the verified token (TenantAuth), never from the request. */
@Controller('documents')
export class DocumentsController {
  constructor(private readonly documents: DocumentsService) {}

  @Post('uploads')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermission(Permission.DocumentsWrite)
  @RateLimit({ name: 'document-upload', limit: 120, windowSeconds: 3600 })
  createUpload(
    @TenantAuth() auth: TenantAuthContext,
    @Body(new ZodValidationPipe(createUploadSchema)) body: z.infer<typeof createUploadSchema>,
    @Req() req: Request,
  ): Promise<UploadTicket> {
    return this.documents.createUpload(auth, body, requestMeta(req));
  }

  /** 202: accepted for processing. The status becomes READY or FAILED later. */
  @Post(':id/confirm')
  @HttpCode(HttpStatus.ACCEPTED)
  @RequirePermission(Permission.DocumentsWrite)
  confirm(
    @TenantAuth() auth: TenantAuthContext,
    @Param('id', idParam) id: string,
    @Req() req: Request,
  ): Promise<DocumentView> {
    return this.documents.confirm(auth, id, requestMeta(req));
  }

  @Post(':id/retry')
  @HttpCode(HttpStatus.ACCEPTED)
  @RequirePermission(Permission.DocumentsWrite)
  retry(
    @TenantAuth() auth: TenantAuthContext,
    @Param('id', idParam) id: string,
    @Req() req: Request,
  ): Promise<DocumentView> {
    return this.documents.retry(auth, id, requestMeta(req));
  }

  @Get()
  @RequirePermission(Permission.DocumentsRead)
  list(
    @TenantAuth() auth: TenantAuthContext,
    @Query(new ZodValidationPipe(listQuerySchema)) query: z.infer<typeof listQuerySchema>,
  ): Promise<DocumentPage> {
    return this.documents.list(auth, query);
  }

  @Get(':id')
  @RequirePermission(Permission.DocumentsRead)
  get(
    @TenantAuth() auth: TenantAuthContext,
    @Param('id', idParam) id: string,
  ): Promise<DocumentView> {
    return this.documents.get(auth, id);
  }

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermission(Permission.DocumentsWrite, { fresh: true })
  remove(
    @TenantAuth() auth: TenantAuthContext,
    @Param('id', idParam) id: string,
    @Req() req: Request,
  ): Promise<void> {
    return this.documents.remove(auth, id, requestMeta(req));
  }
}
