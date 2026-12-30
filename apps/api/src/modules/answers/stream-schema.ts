import { z } from 'zod';
import { aiOperationSchema } from './answer-schema';
import { type AiStreamEvent } from './ports/ai-service.port';

const usage = z.object({
  model: z.string(),
  inputTokens: z.number().int().nullable(),
  outputTokens: z.number().int().nullable(),
});

const citation = z.object({
  number: z.number().int().min(1),
  chunkId: z.uuid(),
  documentId: z.uuid(),
  filename: z.string(),
  pageNumber: z.number().int().nullable(),
  sectionTitle: z.string().nullable(),
  snippet: z.string(),
  score: z.number(),
});

/** Validates each event on arrival, like aiAnswerSchema does for the non-streaming call. */
const schemas = {
  meta: z.object({ searchQuery: z.string(), condensed: z.boolean() }),
  token: z.object({ text: z.string() }),
  citations: z.object({ answer: z.string(), citations: z.array(citation) }),
  usage: usage.extend({ promptVersion: z.string() }),
  no_answer: z.object({ answer: z.string(), usage: usage.nullable() }),
  operations: z.object({ operations: z.array(aiOperationSchema) }),
  done: z.object({}),
  error: z.object({ code: z.string(), message: z.string() }),
} as const;

export function parseAiEvent(event: string, data: string): AiStreamEvent | null {
  if (!(event in schemas)) return null;
  let json: unknown;
  try {
    json = JSON.parse(data);
  } catch {
    return null;
  }
  const type = event as keyof typeof schemas;
  const parsed = schemas[type].safeParse(json);
  return parsed.success ? ({ type, ...parsed.data } as AiStreamEvent) : null;
}
