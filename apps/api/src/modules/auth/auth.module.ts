import { Module } from '@nestjs/common';
import { DatabaseModule } from '../../infrastructure/database/database.module';
import { RedisModule } from '../../infrastructure/redis/redis.module';
import { AuditModule } from '../audit/audit.module';
import { OrganizationsModule } from '../organizations/organizations.module';
import { AccessTokenService } from './access-token.service';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { AuthGuard } from './guards/auth.guard';
import { CsrfGuard } from './guards/csrf.guard';
import { PermissionsGuard } from './guards/permissions.guard';
import { LoginThrottle } from './login-throttle';
import { PasswordService } from './password.service';
import { RefreshTokenService } from './refresh-token.service';

@Module({
  imports: [DatabaseModule, RedisModule, AuditModule, OrganizationsModule],
  controllers: [AuthController],
  providers: [
    AccessTokenService,
    AuthService,
    LoginThrottle,
    PasswordService,
    RefreshTokenService,
    AuthGuard,
    CsrfGuard,
    PermissionsGuard,
  ],
  exports: [AuthGuard, CsrfGuard, PermissionsGuard],
})
export class AuthModule {}
