import { Module } from '@nestjs/common';
import { DatabaseModule } from '../../infrastructure/database/database.module';
import { UsageModule } from '../usage/usage.module';
import { AnswersController } from './answers.controller';
import { AnswersService } from './answers.service';
import { HttpAiService } from './http-ai-service';
import { InternalTokenService } from './internal-token.service';
import { AI_SERVICE } from './ports/ai-service.tokens';

@Module({
  imports: [DatabaseModule, UsageModule],
  controllers: [AnswersController],
  providers: [
    AnswersService,
    InternalTokenService,
    { provide: AI_SERVICE, useClass: HttpAiService },
  ],
  exports: [AI_SERVICE],
})
export class AnswersModule {}
