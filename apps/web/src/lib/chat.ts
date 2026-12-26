export interface ConversationItem {
  id: string;
  title: string | null;
  createdAt: string;
  updatedAt: string;
}
export interface ConversationPage {
  items: ConversationItem[];
  nextCursor: string | null;
}

export interface ChatCitation {
  number: number;
  documentId: string | null;
  chunkId: string | null;
  filename: string;
  pageNumber: number | null;
  sectionTitle: string | null;
  snippet: string;
  score: number;
}

export type MessageStatus = 'STREAMING' | 'COMPLETE' | 'NOT_FOUND' | 'FAILED' | 'CANCELLED';

export interface ChatMessage {
  id: string;
  role: 'USER' | 'ASSISTANT';
  content: string;
  status: MessageStatus;
  errorCode: string | null;
  citations: ChatCitation[];
}
export interface ConversationDetail extends ConversationItem {
  messages: ChatMessage[];
}

/** Events the API streams for one answer (see apps/api chat.types.ts). */
export type ChatStreamEvent =
  | { type: 'start'; conversationId: string; userMessageId: string; assistantMessageId: string }
  | { type: 'meta'; searchQuery: string; condensed: boolean }
  | { type: 'token'; text: string }
  | { type: 'citations'; answer: string; citations: ChatCitation[] }
  | { type: 'no_answer'; answer: string }
  | { type: 'error'; code: string; message: string }
  | { type: 'done'; status: MessageStatus };

const EVENT_TYPES = new Set(['start', 'meta', 'token', 'citations', 'no_answer', 'error', 'done']);

/** Parses one SSE data payload. Unknown or malformed events are ignored, never trusted. */
export function parseChatEvent(event: string, data: string): ChatStreamEvent | null {
  if (!EVENT_TYPES.has(event)) return null;
  try {
    const json = JSON.parse(data) as Record<string, unknown>;
    return typeof json === 'object' ? ({ ...json, type: event } as ChatStreamEvent) : null;
  } catch {
    return null;
  }
}

export const PENDING_ID = 'pending';

/**
 * Applies one stream event to the message list (pure, so it is unit-tested).
 * Streamed text is provisional: `citations` carries the server-validated final text and
 * replaces it, and a failed or cancelled reply keeps whatever text had arrived.
 */
export function applyChatEvent(messages: ChatMessage[], event: ChatStreamEvent): ChatMessage[] {
  const last = messages.at(-1);
  if (event.type === 'start') {
    return messages.map((m) => {
      if (m.id === `${PENDING_ID}-user`) return { ...m, id: event.userMessageId };
      if (m.id === PENDING_ID) return { ...m, id: event.assistantMessageId };
      return m;
    });
  }
  if (last?.role !== 'ASSISTANT') return messages;
  const update = (patch: Partial<ChatMessage>): ChatMessage[] => [
    ...messages.slice(0, -1),
    { ...last, ...patch },
  ];
  switch (event.type) {
    case 'token':
      return update({ content: last.content + event.text });
    case 'citations':
      return update({ content: event.answer, citations: event.citations });
    case 'no_answer':
      return update({ content: event.answer, status: 'NOT_FOUND', citations: [] });
    case 'error':
      return update({ status: 'FAILED', errorCode: event.code });
    case 'done':
      return update({ status: last.status === 'STREAMING' ? event.status : last.status });
    default:
      return messages;
  }
}

/** The optimistic pair shown the moment the user presses Send. */
export function withPendingTurn(messages: ChatMessage[], question: string): ChatMessage[] {
  return [
    ...messages,
    {
      id: `${PENDING_ID}-user`,
      role: 'USER',
      content: question,
      status: 'COMPLETE',
      errorCode: null,
      citations: [],
    },
    {
      id: PENDING_ID,
      role: 'ASSISTANT',
      content: '',
      status: 'STREAMING',
      errorCode: null,
      citations: [],
    },
  ];
}

/** User-facing text for the stable error codes the API and AI service use. */
export function chatErrorMessage(code: string | null): string {
  switch (code) {
    case 'llm_unavailable':
    case 'ai_unavailable':
      return 'The answer service is busy or unavailable. Try again in a moment.';
    case 'ai_stream_broken':
    case 'interrupted':
      return 'The answer was interrupted.';
    default:
      return 'Something went wrong while answering.';
  }
}
