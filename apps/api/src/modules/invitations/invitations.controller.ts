import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Req,
} from '@nestjs/common';
import { type Request } from 'express';
import { z } from 'zod';
import { MemberRole } from '../../generated/prisma/enums';
import { type AuthContext, type TenantAuthContext } from '../../common/http/auth-context';
import { requestMeta } from '../../common/http/request-meta';
import { RateLimit } from '../../common/rate-limit/rate-limit.decorator';
import { ZodValidationPipe } from '../../common/validation/zod-validation.pipe';
import { emailSchema } from '../auth/dto/auth.dto';
import { CurrentAuth, TenantAuth } from '../auth/decorators/current-auth.decorator';
import { RequirePermission } from '../auth/decorators/require-permission.decorator';
import { Permission } from '../rbac/permissions';
import {
  type CreatedInvitation,
  type InvitationView,
  InvitationsService,
} from './invitations.service';

const createInvitationSchema = z.strictObject({ email: emailSchema, role: z.enum(MemberRole) });
const acceptInvitationSchema = z.strictObject({ token: z.string().min(16).max(128) });

@Controller('invitations')
export class InvitationsController {
  constructor(private readonly invitations: InvitationsService) {}

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @RequirePermission(Permission.InvitationsManage, { fresh: true })
  @RateLimit({ name: 'invite', limit: 50, windowSeconds: 3600 })
  create(
    @TenantAuth() auth: TenantAuthContext,
    @Body(new ZodValidationPipe(createInvitationSchema))
    body: z.infer<typeof createInvitationSchema>,
    @Req() req: Request,
  ): Promise<CreatedInvitation> {
    return this.invitations.create(auth, body.email, body.role, requestMeta(req));
  }

  @Get()
  @RequirePermission(Permission.InvitationsManage)
  list(@TenantAuth() auth: TenantAuthContext): Promise<InvitationView[]> {
    return this.invitations.list(auth);
  }

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermission(Permission.InvitationsManage, { fresh: true })
  revoke(
    @TenantAuth() auth: TenantAuthContext,
    @Param('id', new ZodValidationPipe(z.uuid())) id: string,
    @Req() req: Request,
  ): Promise<void> {
    return this.invitations.revoke(auth, id, requestMeta(req));
  }

  /** Any signed-in user; the organization comes from the verified invitation. */
  @Post('accept')
  @HttpCode(HttpStatus.OK)
  @RateLimit({ name: 'invite-accept', limit: 20, windowSeconds: 3600 })
  accept(
    @CurrentAuth() auth: AuthContext,
    @Body(new ZodValidationPipe(acceptInvitationSchema))
    body: z.infer<typeof acceptInvitationSchema>,
    @Req() req: Request,
  ): Promise<{ organizationId: string; role: MemberRole }> {
    return this.invitations.accept(auth, body.token, requestMeta(req));
  }
}
