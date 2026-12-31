/** What the answers module needs from the AI service. The adapter is HTTP (see http-ai-service.ts). */
export interface AiCaller {
  userId: string;
  tenantId: string;
  role: string;
  /** Request id, passed along so one request can be followed across both services. */
  requestId: string | null;
}

export interface AiCitation {
  number: number;
  chunkId: string;
  documentId: string;
  filename: string;
  pageNumber: number | null;
  sectionTitle: string | null;
  snippet: string;
  score: number;
}

/** One metered operation the AI service performed for a request (Phase 5). */
export interface AiOperation {
  kind: 'llm.generate' | 'llm.condense' | 'embedding.query' | 'rerank';
  model: string;
  inputTokens: number;
  outputTokens: number;
  /** Kind-specific count, e.g. (question, passage) pairs scored by a rerank. */
  units: number;
}

export interface AiAnswer {
  status: 'answered' | 'not_found';
  answer: string;
  citations: AiCitation[];
  promptVersion: string;
  usage: { model: string; inputTokens: number | null; outputTokens: number | null } | null;
  operations: AiOperation[];
}

export interface AiHistoryTurn {
  role: 'user' | 'assistant';
  content: string;
}

export interface AiUsage {
  model: string;
  inputTokens: number | null;
  outputTokens: number | null;
}

/** One event of the AI service's answer stream (see apps/ai api/routers/internal.py). */
export type AiStreamEvent =
  | { type: 'meta'; searchQuery: string; condensed: boolean }
  | { type: 'token'; text: string }
  /** `answer` is the validated text: it replaces everything streamed so far. */
  | { type: 'citations'; answer: string; citations: AiCitation[] }
  | ({ type: 'usage'; promptVersion: string } & AiUsage)
  | { type: 'no_answer'; answer: string; usage: AiUsage | null }
  /** Everything metered for this request; sent just before `done` or `error`. */
  | { type: 'operations'; operations: AiOperation[] }
  | { type: 'done' }
  | { type: 'error'; code: string; message: string };

export interface AiService {
  answer(caller: AiCaller, input: { question: string; documentIds?: string[] }): Promise<AiAnswer>;
  /**
   * Streams an answer. Never throws for upstream problems: they arrive as an `error` event,
   * because by then the HTTP response to the browser has already started. Stops quietly
   * when `signal` aborts (the user pressed Stop).
   */
  answerStream(
    caller: AiCaller,
    input: { question: string; documentIds?: string[]; history: AiHistoryTurn[] },
    signal: AbortSignal,
  ): AsyncIterable<AiStreamEvent>;
}
