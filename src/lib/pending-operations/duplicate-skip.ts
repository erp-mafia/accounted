/**
 * Whether approving a proposal skips the check for double booking: its params
 * carry the caller's word to go past the warning (allow_duplicate, force, or
 * the verifikat it says is another payment), so the approval books without it.
 * An approval of several leaves such a proposal to its own card, which says
 * what the warning was about (skipped-duplicate-note.ts), and the record of
 * the skipped check names who asked for it (commit.ts). Pure: read by the
 * page, the bulk route and the agents' batch.
 */
import type { PendingOperation } from '@/types'

/** Where force accepts something else: a sign-off's is the difference the reconciliation still has. */
const FORCE_ACCEPTS_SOMETHING_ELSE: ReadonlySet<PendingOperation['operation_type']> = new Set(['reconciliation_signoff'])

export function skipsDuplicateCheck(op: Pick<PendingOperation, 'operation_type' | 'params'>): boolean {
  const params = op.params ?? {}
  if (params.allow_duplicate === true || typeof params.expected_journal_entry_id === 'string') return true
  // The skattekonto batch names the rows the word covers.
  if (Array.isArray(params.allow_duplicate_ids) && params.allow_duplicate_ids.length > 0) return true
  return params.force === true && !FORCE_ACCEPTS_SOMETHING_ELSE.has(op.operation_type)
}
