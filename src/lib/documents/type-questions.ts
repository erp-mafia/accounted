/**
 * Which documents a person is asked to type ("Vad är det här dokumentet?"):
 * one rule for the count in Att göra (lib/worklist/categories.ts), the items
 * under its row (components/dashboard/StepItems.tsx) and the questions on
 * Granska (GET /api/arkiv/review). The whole rule runs in the query, so a
 * reader that lists a bounded number of them never spends its bound on
 * documents nobody is asked about.
 *
 * Dependency-free on purpose: a client component imports this too.
 */

/**
 * How far back "say what this is" reaches. The read backfill types years of history, and asking about every
 * old document it could not name would bury Att göra. Older ones stay in Dokument's folders, unasked.
 */
export const REVIEW_RECENT_DAYS = 60

/**
 * The PostgREST filters the rule needs. The constraint names the methods
 * only: checking their full signatures against a PostgrestFilterBuilder makes
 * tsc give up (TS2589), the same reason lib/deadlines/open.ts does this.
 */
interface TypeQuestionQuery {
  eq(column: string, value: string | boolean): TypeQuestionQuery
  or(filters: string): TypeQuestionQuery
  gte(column: string, value: string): TypeQuestionQuery
  is(column: string, value: null): TypeQuestionQuery
}

/**
 * Narrows a `document_classifications` query to the documents waiting for a
 * type: recently uploaded and admitted, with a current model classification
 * that is 'other' or uncertain. The query must embed
 * `document_attachments!inner(...)`. A booked document is never asked about:
 * the verifikat already says what it is.
 */
export function filterTypeQuestions<Q extends { [K in keyof TypeQuestionQuery]: unknown }>(query: Q): Q {
  const since = new Date(Date.now() - REVIEW_RECENT_DAYS * 86_400_000).toISOString()
  return (query as unknown as TypeQuestionQuery)
    .eq('is_current', true)
    .eq('decided_by', 'model')
    .eq('relevance', 'relevant')
    .or('doc_type.eq.other,confidence.lt.0.6')
    .eq('document_attachments.admission_state', 'admitted')
    .gte('document_attachments.created_at', since)
    .is('document_attachments.journal_entry_id', null)
    .is('document_attachments.journal_entry_line_id', null) as unknown as Q
}
