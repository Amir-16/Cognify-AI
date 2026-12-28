import { type AiCitation } from '../answers/ports/ai-service.port';

export type MessageStatusName = 'STREAMING' | 'COMPLETE' | 'NOT_FOUND' | 'FAILED' | 'CANCELLED';

export interface CitationView {
  number: number;
  documentId: string | null;
  chunkId: string | null;
  filename: string;
  pageNumber: number | null;
  sectionTitle: string | null;
  snippet: string;
  score: number;
}

export interface MessageView {
  id: string;
  role: 'USER' | 'ASSISTANT';
  content: string;
  status: MessageStatusName;
  errorCode: string | null;
  citations: CitationView[];
  createdAt: Date;
}

export interface ConversationView {
  id: string;
  title: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface ConversationPage {
  items: ConversationView[];
  nextCursor: string | null;
}

export interface ConversationDetail extends ConversationView {
  messages: MessageView[];
}

/** What the browser receives over SSE. `start` is ours; the rest mirror the AI stream. */
export type ChatStreamEvent =
  | { type: 'start'; conversationId: string; userMessageId: string; assistantMessageId: string }
  | { type: 'meta'; searchQuery: string; condensed: boolean }
  | { type: 'token'; text: string }
  | { type: 'citations'; answer: string; citations: AiCitation[] }
  | { type: 'no_answer'; answer: string }
  | { type: 'error'; code: string; message: string }
  | { type: 'done'; status: MessageStatusName };
