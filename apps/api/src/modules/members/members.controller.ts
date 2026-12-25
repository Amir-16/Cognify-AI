import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Req,
} from '@nestjs/common';
import { type Request } from 'express';
import { z } from 'zod';
import { MemberRole } from '../../generated/prisma/enums';
import { type TenantAuthContext } from '../../common/http/auth-context';
import { requestMeta } from '../../common/http/request-meta';
import { ZodValidationPipe } from '../../common/validation/zod-validation.pipe';
import { TenantAuth } from '../auth/decorators/current-auth.decorator';
import { RequirePermission } from '../auth/decorators/require-permission.decorator';
import { Permission } from '../rbac/permissions';
import { type MemberView, MembersService } from './members.service';

const userIdParam = new ZodValidationPipe(z.uuid());
const changeRoleSchema = z.strictObject({ role: z.enum(MemberRole) });

@Controller('members')
export class MembersController {
  constructor(private readonly members: MembersService) {}

  @Get()
  @RequirePermission(Permission.MembersRead)
  list(@TenantAuth() auth: TenantAuthContext): Promise<MemberView[]> {
    return this.members.list(auth);
  }

  @Patch(':userId')
  @RequirePermission(Permission.MembersManage, { fresh: true })
  changeRole(
    @TenantAuth() auth: TenantAuthContext,
    @Param('userId', userIdParam) userId: string,
    @Body(new ZodValidationPipe(changeRoleSchema)) body: z.infer<typeof changeRoleSchema>,
    @Req() req: Request,
  ): Promise<MemberView> {
    return this.members.changeRole(auth, userId, body.role, requestMeta(req));
  }

  /** members:read (every role) so anyone can leave; the service checks members:manage for others. */
  @Delete(':userId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermission(Permission.MembersRead, { fresh: true })
  remove(
    @TenantAuth() auth: TenantAuthContext,
    @Param('userId', userIdParam) userId: string,
    @Req() req: Request,
  ): Promise<void> {
    return this.members.remove(auth, userId, requestMeta(req));
  }
}
