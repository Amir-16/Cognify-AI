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

export interface AiAnswer {
  status: 'answered' | 'not_found';
  answer: string;
  citations: AiCitation[];
  promptVersion: string;
  usage: { model: string; inputTokens: number | null; outputTokens: number | null } | null;
}

export interface AiService {
  answer(caller: AiCaller, input: { question: string; documentIds?: string[] }): Promise<AiAnswer>;
}
