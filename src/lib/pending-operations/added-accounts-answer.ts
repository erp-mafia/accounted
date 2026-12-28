/**
 * The answer of an approval that added accounts to the chart
 * (lib/bookkeeping/accounts-on-approval.ts) and then booked nothing: the
 * refusal as it was, and that the accounts were added all the same, so
 * nobody finds an account in the kontoplan they were not told about.
 *
 * One place for every approval door: the Swedish is the result's error, the
 * English its data.message_en (the pair refusal-answer.ts reads), and
 * data.added_accounts names the accounts for a client.
 */
import { getBASReference } from '@/lib/bookkeeping/bas-reference'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import { getErrorEntry } from '@/lib/errors/structured-errors'
import { personRefusalText, stripAgentWording } from './approval-refusal'
import type { CommitResult } from './commit'

/** What an approval did before its answer: the accounts it added, and whether a failure left the booking unknown. */
export interface ApprovalProgress {
  addedAccounts: string[]
  /** The booking failed without a refusal (a lost answer, a database failure): it may have been made. */
  bookingUnknown: boolean
}

/** The text with the full stop it may lack, so that another sentence can follow. */
export const sentence = (text: string): string => (/[.!?]$/.test(text) ? text : `${text}.`)

export function withAddedAccounts(result: CommitResult, progress: ApprovalProgress): CommitResult {
  const { addedAccounts } = progress
  if (addedAccounts.length === 0 || result.status === 'committed') return result

  const accounts = addedAccounts.map((number) => [number, getBASReference(number)?.account_name].filter(Boolean).join(' ')).join(', ')
  const many = addedAccounts.length > 1
  // Said only of a refusal: after a lost answer or half a commit, whether the
  // proposal was booked is what the result itself says it does not know.
  const refused = !progress.bookingUnknown && result.operation_status !== 'failed_partial' && (result.http_status ?? 500) < 500
  const sv = `${many ? 'Kontona' : 'Kontot'} ${accounts} lades till i kontoplanen${refused ? ', men förslaget bokfördes inte' : ''}.`
  const en = `${many ? 'Accounts' : 'Account'} ${accounts} ${many ? 'were' : 'was'} added to the chart of accounts${refused ? ', but the proposal was not booked' : ''}.`

  // A thrown error can be raw English: a person's sentence first, as the app
  // would have answered it without this one.
  const reason =
    result.error && personRefusalText(result.error)
      ? result.error
      : getErrorMessage(stripAgentWording(result.error) || null, { statusCode: result.http_status ?? 500 })
  const ownEnglish = typeof result.data?.message_en === 'string' ? result.data.message_en : null
  const reasonEn =
    ownEnglish ?? getErrorEntry(result.code ?? 'PENDING_OPERATION_COMMIT_FAILED')?.message_en ?? 'The approval was refused.'
  return {
    ...result,
    error: `${sentence(reason)} ${sv}`,
    data: { ...(result.data ?? {}), message_en: `${sentence(reasonEn)} ${en}`, added_accounts: [...addedAccounts] },
  }
}
