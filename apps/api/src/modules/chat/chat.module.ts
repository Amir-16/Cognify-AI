import { Module } from '@nestjs/common';
import { DatabaseModule } from '../../infrastructure/database/database.module';
import { AnswersModule } from '../answers/answers.module';
import { ChatController } from './chat.controller';
import { ChatService } from './chat.service';

@Module({
  imports: [DatabaseModule, AnswersModule],
  controllers: [ChatController],
  providers: [ChatService],
})
export class ChatModule {}
