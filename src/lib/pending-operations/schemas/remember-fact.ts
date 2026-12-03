import { z } from 'zod'

// Commit-boundary re-validation for the staged remember_fact operation
// (gnubok_remember_fact on a company whose agent facts wait for approval,
// company_settings.agent_memory_requires_approval). The tool wrote the fact
// inactive; the approval makes it active (lib/agent-context/save-fact.ts).

export const RememberFactParamsSchema = z.object({
  fact_id: z.string().uuid(),
  /** The active fact the proposal updates; retired at the approval. */
  replaces: z.string().uuid().nullable(),
  /** The open question the fact answers; marked answered at the approval. */
  answers_question_id: z.string().trim().min(1).max(100).nullable(),
  /** The agent client that taught it: the door the question's answer is recorded through. */
  client: z.string().max(100).nullable(),
})

export type RememberFactParams = z.infer<typeof RememberFactParamsSchema>
