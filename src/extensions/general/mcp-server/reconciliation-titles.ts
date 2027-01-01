/**
 * The titles of the staged reconciliation operations, as a person reads them
 * in the approval queue (crm#1938).
 *
 * An account_key ("bank:<cash account id>", "manual:<BAS>", "skattekonto") is
 * how the tools address an account. The titles were built from it, so the
 * queue read "Markera bank:3f2a... som avstämt" and two accounts at the same
 * bank could not be told apart without opening each proposal. A title names
 * the account the way the Avstämning page lists it (its name and its BAS
 * account), an outside row by its date and text, and a residual by what it
 * is. No key, id or code of ours belongs in a title.
 *
 * Every title and every word of ours in it is a stagedTitle
 * (lib/pending-operations/staged-title.ts), so the queue says it in the
 * approver's language; names read from the books stay as they are.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { isUuid } from '@/lib/invariants/uuid'
import { createLogger } from '@/lib/logger'
import { RESIDUAL_KINDS, type ResidualKind } from '@/lib/reconciliation/residual'
import { parseAccountKey } from '@/lib/reconciliation/schemas'
import { resolveSkattekontoAccount } from '@/lib/skatteverket/skattekonto-account'
import { localizedValue, stagedTitle, type StagedTitle } from '@/lib/pending-operations/staged-title'

const log = createLogger('mcp-server:reconciliation-titles')

/** What the account is called when its name cannot be read: never the key. */
const UNNAMED: Record<'bank' | 'skattekonto' | 'manual', StagedTitle> = {
  bank: stagedTitle('the_bank_account')`bankkontot`,
  skattekonto: stagedTitle('skattekonto')`Skattekonto`,
  manual: stagedTitle('the_account')`kontot`,
}

/** The label of an account: its name and BAS account as read, or words of ours around the number. */
export type AccountTitleLabel = string | StagedTitle

/**
 * "Företagskonto (1930)", "Skattekonto (1630)", "Kundfordringar (1510)": the
 * account behind an account_key. A read that fails costs the name, never the
 * staging: the title then says "bankkontot" or the BAS account alone.
 */
export async function accountKeyLabel(supabase: SupabaseClient, companyId: string, accountKey: string): Promise<AccountTitleLabel> {
  const parsed = parseAccountKey(accountKey)
  if (!parsed) return UNNAMED.manual
  try {
    if (parsed.kind === 'skattekonto') {
      return stagedTitle('skattekonto_account')`Skattekonto (${await resolveSkattekontoAccount(supabase, companyId)})`
    }
    if (parsed.kind === 'bank') {
      // read-error-ignored: names the account in a staged title only; the title falls back to "bankkontot"
      const { data } = await supabase
        .from('cash_accounts')
        .select('name, ledger_account')
        .eq('company_id', companyId)
        .eq('id', parsed.cashAccountId)
        .maybeSingle<{ name: string | null; ledger_account: string | null }>()
      if (!data?.ledger_account) return UNNAMED.bank
      const name = data.name?.trim()
      // The Avstämning list's own fallback for an account without a name.
      return name ? `${name} (${data.ledger_account})` : stagedTitle('bank_account_number')`Bankkonto ${data.ledger_account}`
    }
    // read-error-ignored: names the account in a staged title only; the title falls back to the BAS number
    const { data } = await supabase
      .from('chart_of_accounts')
      .select('account_name')
      .eq('company_id', companyId)
      .eq('account_number', parsed.accountNumber)
      .maybeSingle<{ account_name: string | null }>()
    const name = data?.account_name?.trim()
    return name ? `${name} (${parsed.accountNumber})` : stagedTitle('account_number')`Konto ${parsed.accountNumber}`
  } catch (err) {
    log.warn('account label read failed; the title names the account without it', {
      companyId,
      kind: parsed.kind,
      error: err instanceof Error ? err.message : String(err),
    })
    return parsed.kind === 'manual' ? stagedTitle('account_number')`Konto ${parsed.accountNumber}` : UNNAMED[parsed.kind]
  }
}

/**
 * "2026-10-03 Hyra kontor": one outside row (a bank transaction or a
 * skattekonto row) by its date and text. Null when it cannot be read; the
 * title then says "en rad".
 */
export async function outsideRowLabel(
  supabase: SupabaseClient,
  companyId: string,
  accountKey: string,
  rowId: string,
): Promise<string | null> {
  const parsed = parseAccountKey(accountKey)
  if (!parsed || parsed.kind === 'manual' || !isUuid(rowId)) return null
  try {
    if (parsed.kind === 'bank') {
      // read-error-ignored: names the row in a staged title only; the title then says "en rad"
      const { data } = await supabase
        .from('transactions')
        .select('date, description, merchant_name')
        .eq('company_id', companyId)
        .eq('id', rowId)
        .maybeSingle<{ date: string | null; description: string | null; merchant_name: string | null }>()
      return data ? [data.date, data.description || data.merchant_name].filter(Boolean).join(' ') || null : null
    }
    // read-error-ignored: names the row in a staged title only; the title then says "en rad"
    const { data } = await supabase
      .from('skattekonto_transactions')
      .select('transaktionsdatum, transaktionstext')
      .eq('company_id', companyId)
      .eq('id', rowId)
      .maybeSingle<{ transaktionsdatum: string | null; transaktionstext: string | null }>()
    return data ? [data.transaktionsdatum, data.transaktionstext].filter(Boolean).join(' ') || null : null
  } catch (err) {
    log.warn('outside row read failed; the title names no row', {
      companyId,
      kind: parsed.kind,
      error: err instanceof Error ? err.message : String(err),
    })
    return null
  }
}

const rowCount = (count: number) =>
  count === 1 ? stagedTitle('row_count_one')`${count} rad` : stagedTitle('row_count')`${count} rader`

/** `settledEntryCount`: the verifikat settled against each other when every pair is such a settlement, else null. */
export function reconciliationMatchTitle(
  account: AccountTitleLabel,
  pairCount: number,
  settledEntryCount: number | null,
): StagedTitle {
  return settledEntryCount !== null
    ? stagedTitle('reconciliation_match_settled')`Koppla ${settledEntryCount} verifikat mot varandra på ${account}`
    : stagedTitle('reconciliation_match')`Koppla ${rowCount(pairCount)} på ${account}`
}

/**
 * `row`: the outside row's label, null when it could not be read; 'settlement' for verifikat settled against each other.
 * `together`: how many rows go at once, for a row linked together with others (unmatchedTogether).
 */
export function reconciliationUnmatchTitle(
  account: AccountTitleLabel,
  row: string | null | 'settlement',
  together = 1,
): StagedTitle {
  if (together > 1) {
    return stagedTitle('reconciliation_unmatch_group')`Koppla från ${rowCount(together)} som kopplats tillsammans på ${account}`
  }
  if (row === 'settlement') {
    return stagedTitle('reconciliation_unmatch_settled')`Koppla från verifikat som kopplats mot varandra på ${account}`
  }
  return row
    ? stagedTitle('reconciliation_unmatch_row')`Koppla från rad på ${account}: ${row}`
    : stagedTitle('reconciliation_unmatch')`Koppla från en rad på ${account}`
}

export function reconciliationSignoffTitle(account: AccountTitleLabel, throughDate: string): StagedTitle {
  return stagedTitle('reconciliation_signoff')`Markera ${account} som avstämt t.o.m. ${throughDate}`
}

export function reconciliationResidualTitle(
  account: AccountTitleLabel,
  residual: { amount: number; currency: string; kind: ResidualKind; rows: number },
): StagedTitle {
  const spec = RESIDUAL_KINDS[residual.kind]
  const what = spec
    ? localizedValue(spec.label_sv.toLowerCase(), spec.label_en.toLowerCase())
    : stagedTitle('residual')`restpost`
  return stagedTitle('reconciliation_residual')`Bokför restpost ${residual.amount} ${residual.currency} (${what}) på ${account} och koppla ${rowCount(residual.rows)}`
}
