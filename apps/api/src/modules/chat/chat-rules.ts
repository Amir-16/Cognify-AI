import { type AiHistoryTurn } from '../answers/ports/ai-service.port';

/** Limits that keep one conversation (and one request) bounded. */
export const CHAT_LIMITS = {
  /** Most recent question/answer pairs sent to the AI service for follow-ups. */
  historyPairs: 3,
  historyTurnChars: 1500,
  /** A conversation stops accepting messages here: start a new one. */
  maxMessages: 200,
  maxAnswerChars: 20_000,
  titleChars: 60,
  /**
   * A reply still STREAMING after this long was orphaned (server crash): treat it as failed.
   * Must stay well above the longest legitimate stream (AI call budget is ~3 minutes).
   */
  staleStreamingMs: 10 * 60_000,
} as const;

export interface HistoryMessage {
  role: 'USER' | 'ASSISTANT';
  content: string;
  status: 'STREAMING' | 'COMPLETE' | 'NOT_FOUND' | 'FAILED' | 'CANCELLED';
}

/**
 * Chooses what the model may see of the past (oldest first). Only finished question/answer
 * pairs count: a failed or cancelled reply is partial text, and "not found" replies teach the
 * condenser nothing. At most `historyPairs` pairs, each turn cut to a safe length.
 */
export function buildHistory(messages: readonly HistoryMessage[]): AiHistoryTurn[] {
  const pairs: AiHistoryTurn[][] = [];
  for (let i = 0; i + 1 < messages.length; i++) {
    const q = messages[i];
    const a = messages[i + 1];
    if (q?.role === 'USER' && a?.role === 'ASSISTANT' && a.status === 'COMPLETE') {
      pairs.push([
        { role: 'user', content: clip(q.content) },
        { role: 'assistant', content: clip(a.content) },
      ]);
      i++;
    }
  }
  return pairs.slice(-CHAT_LIMITS.historyPairs).flat();
}

function clip(text: string): string {
  return text.length > CHAT_LIMITS.historyTurnChars
    ? text.slice(0, CHAT_LIMITS.historyTurnChars)
    : text;
}

export function titleFrom(question: string): string {
  const oneLine = question.replace(/\s+/g, ' ').trim();
  return oneLine.length > CHAT_LIMITS.titleChars
    ? `${oneLine.slice(0, CHAT_LIMITS.titleChars - 1)}…`
    : oneLine;
}
