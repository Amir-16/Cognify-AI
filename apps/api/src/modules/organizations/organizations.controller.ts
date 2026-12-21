import { Body, Controller, Get, HttpCode, HttpStatus, Post, Req } from '@nestjs/common';
import { type Request } from 'express';
import { type AuthContext, type TenantAuthContext } from '../../common/http/auth-context';
import { AppError } from '../../common/http/app-error';
import { requestMeta } from '../../common/http/request-meta';
import { RateLimit } from '../../common/rate-limit/rate-limit.decorator';
import { ZodValidationPipe } from '../../common/validation/zod-validation.pipe';
import { CurrentAuth, TenantAuth } from '../auth/decorators/current-auth.decorator';
import { RequirePermission } from '../auth/decorators/require-permission.decorator';
import { Permission } from '../rbac/permissions';
import { type CreateOrganizationBody, createOrganizationSchema } from './organization.schemas';
import { OrganizationsService, type OrganizationSummary } from './organizations.service';

@Controller('organizations')
export class OrganizationsController {
  constructor(private readonly organizations: OrganizationsService) {}

  /** Any signed-in user may create an organization; they become its owner. */
  @Post()
  @HttpCode(HttpStatus.CREATED)
  @RateLimit({ name: 'org-create', limit: 10, windowSeconds: 3600 })
  create(
    @CurrentAuth() auth: AuthContext,
    @Body(new ZodValidationPipe(createOrganizationSchema)) body: CreateOrganizationBody,
    @Req() req: Request,
  ): Promise<OrganizationSummary> {
    return this.organizations.create(auth.userId, body.name, requestMeta(req));
  }

  /** The active organization (from the access token). */
  @Get('current')
  @RequirePermission(Permission.MembersRead)
  async current(@TenantAuth() auth: TenantAuthContext): Promise<OrganizationSummary> {
    const organization = await this.organizations.get(auth.tenantId, auth.userId);
    if (!organization)
      throw new AppError(HttpStatus.NOT_FOUND, 'ORGANIZATION_NOT_FOUND', 'Organization not found.');
    return organization;
  }
}
