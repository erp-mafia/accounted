import type { SupabaseClient } from '@supabase/supabase-js'
import { seedStandardBASAccounts } from './account-backfill'
import { getBASReference } from './bas-reference'
import { AccountsNotInChartError } from './errors'

/**
 * A proposal may book on a standard BAS account the company's chart lacks:
 * the account is added when a person approves, in the same step as the
 * booking. One rule for every proposal that states its verifikat lines
 * (gnubok_create_voucher, gnubok_categorize_transaction,
 * gnubok_bulk_book_transactions and the v1 doors that stage them):
 *
 *   - staging names the accounts in preview_data.will_activate_accounts,
 *     which the approval card says in words;
 *   - the approval adds exactly those (addStagedAccounts) before it books.
 *     They stay when the booking is then refused, and the answer says so
 *     (lib/pending-operations/added-accounts-answer.ts): an unused BAS
 *     account changes no figure, and a posted verifikat may already use it.
 *
 * A number outside the chart and BAS 2026 has no name or type to add it
 * with, and an account somebody deactivated is theirs to bring back: both
 * are refused at staging (./unusable-accounts.ts). A door that books without
 * a person approving adds nothing here.
 */
export interface AccountsOutsideChart {
  /** Standard BAS accounts the chart lacks: an approval adds them. */
  addable: string[]
  /** In neither the chart nor BAS 2026. */
  unknown: string[]
  /** In the chart, but deactivated. */
  inactive: string[]
}

/** The accounts a booking names, sorted against the chart (number to whether it is active). */
export function accountsOutsideChart(
  accountNumbers: readonly string[],
  chart: ReadonlyMap<string, boolean>,
): AccountsOutsideChart {
  const numbers = [...new Set(accountNumbers)]
  const missing = numbers.filter((number) => !chart.has(number))
  return {
    addable: missing.filter((number) => getBASReference(number)),
    unknown: missing.filter((number) => !getBASReference(number)),
    inactive: numbers.filter((number) => chart.get(number) === false),
  }
}

/**
 * What staging puts on a proposal for them: the field the approval reads,
 * and the BAS name on their lines, which no chart has yet. Nothing when the
 * chart has every account.
 */
export function withAccountsAddedOnApproval<L extends { account_number: string; account_name?: string }>(
  lines: readonly L[],
  added: readonly string[],
): { lines: L[]; will_activate_accounts?: string[] } {
  const booked = added.filter((number) => lines.some((line) => line.account_number === number))
  if (booked.length === 0) return { lines: [...lines] }
  return {
    lines: lines.map((line) => {
      const name = booked.includes(line.account_number) ? getBASReference(line.account_number)?.account_name : undefined
      return name ? { ...line, account_name: name } : line
    }),
    will_activate_accounts: booked,
  }
}

/**
 * The accounts a proposal's card says its approval adds: the ones named on
 * the preview that its own lines book, so a stored name no line uses adds
 * nothing.
 */
export function stagedAccountsToAdd(previewData: unknown): string[] {
  const preview = (previewData ?? {}) as Record<string, unknown>
  const named = preview.will_activate_accounts
  if (!Array.isArray(named)) return []
  // The lines on the preview itself, or on the verifikat it states: a supplier
  // invoice marked as paid, and the registration it books first.
  const lines = [preview, preview.journal_entry, preview.registration_entry].flatMap((entry) => {
    const own = (entry as { lines?: unknown } | null | undefined)?.lines
    return Array.isArray(own) ? own : []
  })
  const booked = new Set(lines.map((line) => (line as { account_number?: unknown } | null)?.account_number))
  return named.filter((number): number is string => typeof number === 'string' && booked.has(number))
}

/**
 * Add them, at the approval and before it books: only standard BAS accounts
 * the chart still lacks. Answers the ones this approval added. An account
 * that came into the chart since staging is left as it is, a deactivated one
 * too: the booking then refuses it. Throws AccountsNotInChartError when the
 * database takes no new account from this caller, which hands the proposal
 * back unbooked.
 */
export async function addStagedAccounts(
  supabase: SupabaseClient,
  companyId: string,
  userId: string,
  previewData: unknown,
): Promise<string[]> {
  const named = stagedAccountsToAdd(previewData)
  if (named.length === 0) return []
  const { added, failed } = await seedStandardBASAccounts(supabase, companyId, userId, named)
  if (failed.length > 0) throw new AccountsNotInChartError(failed)
  return added
}
