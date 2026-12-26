import { Module } from '@nestjs/common';
import { AnswersModule } from '../answers/answers.module';
import { ChatController } from './chat.controller';
import { ChatService } from './chat.service';

@Module({
  imports: [AnswersModule],
  controllers: [ChatController],
  providers: [ChatService],
})
export class ChatModule {}
