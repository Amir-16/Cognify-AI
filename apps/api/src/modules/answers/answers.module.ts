import { Module } from '@nestjs/common';
import { AnswersController } from './answers.controller';
import { HttpAiService } from './http-ai-service';
import { InternalTokenService } from './internal-token.service';
import { AI_SERVICE } from './ports/ai-service.tokens';

@Module({
  controllers: [AnswersController],
  providers: [InternalTokenService, { provide: AI_SERVICE, useClass: HttpAiService }],
  exports: [AI_SERVICE],
})
export class AnswersModule {}
