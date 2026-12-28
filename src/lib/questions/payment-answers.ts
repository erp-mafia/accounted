/**
 * A person's answer about a payment ("Vad var kortköpet den 5 november?")
 * helps whoever books that payment. Once it is booked the verifikat says it,
 * and the answer is no longer a fact about the company: an agent is not given
 * it among the facts any more. The answer stays on the question, and the fact
 * stays saved.
 *
 * Read each time, never stored: a payment whose booking is reversed is
 * unbooked again, and the answer is given again.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { createLogger } from '@/lib/logger'
import { readInSlices } from '@/lib/supabase/read-in-slices'
import { applyBookedFilter } from '@/lib/transactions/unbooked'
import { answerAsGiven, isAnswerFactContent, questionOfFactRef } from './answer-fact'
import { toQuestion, type QuestionRow } from './rows'

const log = createLogger('questions')

/** A saved fact (agent_memory), as far as this rule reads it. */
export interface SavedAnswer {
  id: string
  content: string
  source_ref?: string | null
  is_pinned?: boolean | null
}

/**
 * The ids of the facts that only answer a question about payments that are
 * all booked: the fact a person's own answer saved, to a question that rests
 * on bank rows and nothing else. A fact someone pinned, or has worded anew
 * since, was made to last and is never among them; nor is one an agent worded.
 *
 * Costs nothing for a company without such answers. Best-effort: none when a
 * read fails (with a log line), so the facts are given as before.
 */
export async function answersToBookedPayments(supabase: SupabaseClient, companyId: string, facts: readonly SavedAnswer[]): Promise<Set<string>> {
  const answers = new Map<string, SavedAnswer>()
  const questionIds = new Set<string>()
  for (const fact of facts) {
    const questionId = fact.is_pinned ? null : questionOfFactRef(fact.source_ref)
    if (!questionId) continue
    answers.set(fact.id, fact)
    questionIds.add(questionId)
  }
  if (questionIds.size === 0) return new Set()

  const questions = await readInSlices<QuestionRow>([...questionIds], (ids) =>
    supabase
      .from('company_questions')
      .select('id, status, close_reason, question, why, options, evidence, actor_label, client, answer_option, answer_text, answered_at, answered_via, fact_id, created_at')
      .eq('company_id', companyId)
      .eq('status', 'answered')
      .in('id', ids),
  )
  const paymentsOf = new Map<string, string[]>()
  for (const row of questions.data) {
    const question = toQuestion(row)
    // The fact the question names, also when two answers at once saved one each.
    const fact = question.fact_id ? answers.get(question.fact_id) : undefined
    const answer = answerAsGiven(question)
    if (!fact || !answer || !isAnswerFactContent(fact.content, question.question, answer)) continue
    if (question.evidence.length === 0 || question.evidence.some((ref) => ref.kind !== 'transaction')) continue
    paymentsOf.set(fact.id, question.evidence.map((ref) => ref.id))
  }

  const payments = await readInSlices<{ id: string }>([...new Set([...paymentsOf.values()].flat())], (ids) =>
    applyBookedFilter(supabase.from('transactions').select('id').eq('company_id', companyId).in('id', ids)),
  )
  const error = questions.error ?? payments.error
  if (error) {
    log.warn('whether the answered payments are booked could not be read', { companyId, error: error.message })
    return new Set()
  }
  const booked = new Set(payments.data.map((row) => row.id))
  return new Set([...paymentsOf].filter(([, ids]) => ids.every((id) => booked.has(id))).map(([factId]) => factId))
}

/** The facts without the answers to booked payments, in the order they came. */
export async function withoutAnswersToBookedPayments<T extends SavedAnswer>(supabase: SupabaseClient, companyId: string, facts: readonly T[]): Promise<T[]> {
  const settled = await answersToBookedPayments(supabase, companyId, facts)
  return facts.filter((fact) => !settled.has(fact.id))
}
