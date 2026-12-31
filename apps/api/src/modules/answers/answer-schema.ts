import { z } from 'zod';

export const aiOperationSchema = z.object({
  kind: z.enum(['llm.generate', 'llm.condense', 'embedding.query', 'rerank']),
  model: z.string(),
  inputTokens: z.number().int().min(0),
  outputTokens: z.number().int().min(0),
  units: z.number().int().min(0),
});

/**
 * The AI service's response, validated on arrival: we don't pass along (or crash on) a
 * shape we didn't expect. Shared with the Python side through packages/contracts/fixtures.
 */
export const aiAnswerSchema = z.object({
  status: z.enum(['answered', 'not_found']),
  answer: z.string(),
  citations: z.array(
    z.object({
      number: z.number().int().min(1),
      chunkId: z.uuid(),
      documentId: z.uuid(),
      filename: z.string(),
      pageNumber: z.number().int().nullable(),
      sectionTitle: z.string().nullable(),
      snippet: z.string(),
      score: z.number(),
    }),
  ),
  promptVersion: z.string(),
  usage: z
    .object({
      model: z.string(),
      inputTokens: z.number().int().nullable(),
      outputTokens: z.number().int().nullable(),
    })
    .nullable(),
  /** Defaults to none so an older AI service (rolling deploy) is still understood. */
  operations: z.array(aiOperationSchema).default([]),
});
