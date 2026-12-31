import { Module } from '@nestjs/common';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { ProblemDetailsFilter } from './common/errors/problem-details.filter';
import { RateLimitGuard } from './common/rate-limit/rate-limit.guard';
import { RateLimitModule } from './common/rate-limit/rate-limit.module';
import { ConfigModule } from './config/config.module';
import { LoggerModule } from './infrastructure/logger/logger.module';
import { AuthModule } from './modules/auth/auth.module';
import { AuthGuard } from './modules/auth/guards/auth.guard';
import { CsrfGuard } from './modules/auth/guards/csrf.guard';
import { PermissionsGuard } from './modules/auth/guards/permissions.guard';
import { AnswersModule } from './modules/answers/answers.module';
import { ChatModule } from './modules/chat/chat.module';
import { DocumentsModule } from './modules/documents/documents.module';
import { HealthModule } from './modules/health/health.module';
import { IngestionModule } from './modules/ingestion/ingestion.module';
import { InvitationsModule } from './modules/invitations/invitations.module';
import { MembersModule } from './modules/members/members.module';
import { OrganizationsModule } from './modules/organizations/organizations.module';
import { UsageModule } from './modules/usage/usage.module';

@Module({
  imports: [
    ConfigModule,
    LoggerModule,
    RateLimitModule,
    HealthModule,
    AuthModule,
    OrganizationsModule,
    MembersModule,
    InvitationsModule,
    DocumentsModule,
    AnswersModule,
    ChatModule,
    UsageModule,
    IngestionModule,
  ],
  providers: [
    { provide: APP_FILTER, useClass: ProblemDetailsFilter },
    // Global guards run in this order, cheapest and broadest first:
    // flood control -> CSRF -> who are you -> what may you do.
    { provide: APP_GUARD, useExisting: RateLimitGuard },
    { provide: APP_GUARD, useExisting: CsrfGuard },
    { provide: APP_GUARD, useExisting: AuthGuard },
    { provide: APP_GUARD, useExisting: PermissionsGuard },
  ],
})
export class AppModule {}
