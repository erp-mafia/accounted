import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import type { SupabaseClient } from '@supabase/supabase-js'
import { userFacing } from '@/lib/errors/user-facing'

/** The registry code a refused second IB answers with (structured-errors.ts). */
export const OPENING_BALANCE_EXISTS_CODE = 'OB_PERIOD_ALREADY_HAS_BALANCES'

export interface ExistingOpeningBalance {
  /** Null only when the year is flagged as having an IB but names no entry. */
  journal_entry_id: string | null
  voucher_label: string | null
  /**
   * True when fiscal_periods.opening_balance_entry_id points at this entry.
   * Only then can gnubok_correct_opening_balances replace it: that operation
   * reads the pointer and answers OB_CORRECT_NO_EXISTING without it.
   */
  linked: boolean
  /** The SIE import that booked it, when one did. */
  import_batch_id?: string | null
}

interface PeriodPointerRow {
  opening_balances_set: boolean | null
  opening_balance_entry_id: string | null
  opening_balance_entry?: { voucher_series?: string | null; voucher_number?: number | null; import_batch_id?: string | null } | null
}

/**
 * The fiscal year's existing ingående balans, or null when it has none.
 *
 * Two sources, because neither alone is proof: the period pointer
 * (opening_balances_set / opening_balance_entry_id) is set by the IB flows
 * and the year-end close, while an IB booked through gnubok_create_voucher
 * with is_opening_balance, or one a replaced SIE import left behind, is a
 * posted source_type='opening_balance' entry with no pointer. A reversed IB is
 * not counted: reverseEntry clears the pointer and the entry is no longer
 * 'posted', so storno then a new IB stays possible.
 *
 * Throws on a failed read so callers fail closed against a duplicate IB.
 */
export async function findExistingOpeningBalance(
  supabase: SupabaseClient,
  companyId: string,
  fiscalPeriodId: string,
): Promise<ExistingOpeningBalance | null> {
  const { data: period, error: periodError } = await supabase
    .from('fiscal_periods')
    .select(
      'opening_balances_set, opening_balance_entry_id, opening_balance_entry:journal_entries!opening_balance_entry_id(voucher_series, voucher_number, import_batch_id)',
    )
    .eq('id', fiscalPeriodId)
    .eq('company_id', companyId)
    .maybeSingle()
  if (periodError) throw new Error(periodError.message)

  const pointer = (period as PeriodPointerRow | null) ?? null
  if (pointer?.opening_balance_entry_id) {
    const ref = pointer.opening_balance_entry
    return {
      journal_entry_id: pointer.opening_balance_entry_id,
      voucher_label: ref?.voucher_number ? formatVoucher(ref, { separator: '-' }) : null,
      linked: true,
      import_batch_id: ref?.import_batch_id,
    }
  }

  const { data: entries, error: entriesError } = await supabase
    .from('journal_entries')
    .select('id, voucher_series, voucher_number, import_batch_id')
    .eq('company_id', companyId)
    .eq('fiscal_period_id', fiscalPeriodId)
    .eq('source_type', 'opening_balance')
    .eq('status', 'posted')
    .order('voucher_number', { ascending: true })
    .limit(1)
  if (entriesError) throw new Error(entriesError.message)

  const first = (entries ?? [])[0] as
    | { id: string; voucher_series: string | null; voucher_number: number | null; import_batch_id?: string | null }
    | undefined
  if (first) {
    return {
      journal_entry_id: first.id,
      voucher_label: first.voucher_number ? formatVoucher(first, { separator: '-' }) : null,
      linked: false,
      import_batch_id: first.import_batch_id,
    }
  }

  if (pointer?.opening_balances_set) {
    return { journal_entry_id: null, voucher_label: null, linked: false }
  }
  return null
}

/**
 * Swedish refusal for a second IB in a year that already has one. A second IB
 * verifikat is read by every report as one IB plus one movement of the same
 * balances, so the year's balances count twice.
 */
export function existingOpeningBalanceMessage(existing: ExistingOpeningBalance): string {
  const which = existing.voucher_label ? ` (verifikation ${existing.voucher_label})` : ''
  const remedy = existing.linked
    ? 'Ändra den med gnubok_correct_opening_balances, eller makulera den med gnubok_reverse_journal_entry och bokför sedan en ny.'
    : 'Makulera den med gnubok_reverse_journal_entry och bokför sedan en ny.'
  return (
    `Räkenskapsåret har redan en ingående balans${which}. ` +
    'En andra IB-verifikation läses av rapporterna som IB plus en rörelse med samma belopp, så saldona räknas dubbelt. ' +
    remedy
  )
}

/**
 * A second IB refused. Carries the existing one, and its Swedish sentence is
 * the message every door shows (userFacing keeps it through the structured
 * envelope; OB_PERIOD_ALREADY_HAS_BALANCES answers 409).
 */
export class OpeningBalanceExistsError extends Error {
  readonly code = OPENING_BALANCE_EXISTS_CODE
  constructor(readonly existing: ExistingOpeningBalance) {
    super(existingOpeningBalanceMessage(existing))
    this.name = 'OpeningBalanceExistsError'
    userFacing(this, OPENING_BALANCE_EXISTS_CODE)
  }
}

/**
 * Refuse a new IB for a year that already has one: the one question every IB
 * writer asks before it draws a voucher number (setOpeningBalances, the
 * year-end carry, gnubok_create_voucher with is_opening_balance). Throws
 * OpeningBalanceExistsError on a hit, and the read's own error on a failed
 * read, so a writer fails closed.
 */
export async function assertNoOpeningBalance(
  supabase: SupabaseClient,
  companyId: string,
  fiscalPeriodId: string,
): Promise<void> {
  const existing = await findExistingOpeningBalance(supabase, companyId, fiscalPeriodId)
  if (existing) throw new OpeningBalanceExistsError(existing)
}

/**
 * Point the year at its posted IB (opening_balance_entry_id) and flag it
 * (opening_balances_set), as every IB writer must: correction
 * (gnubok_correct_opening_balances, POST /opening-balances/correct) and the
 * continuity check read the pointer. Returns the update's error for the
 * caller to report; the IB itself is posted either way.
 */
export async function linkOpeningBalance(
  supabase: SupabaseClient,
  companyId: string,
  fiscalPeriodId: string,
  entryId: string,
): Promise<{ message: string } | null> {
  const { error } = await supabase
    .from('fiscal_periods')
    .update({ opening_balance_entry_id: entryId, opening_balances_set: true })
    .eq('id', fiscalPeriodId)
    .eq('company_id', companyId)
  return error ?? null
}

/** The registry code an IB that names too few accounts is refused with (structured-errors.ts). */
export const OPENING_BALANCE_LEAVES_ACCOUNTS_OUT_CODE = 'OB_LEAVES_ACCOUNTS_OUT'

/**
 * The balance-sheet accounts the year starting on `periodStart` opens on, from
 * the years before it, that are not among `accounts`. A year opens on its IB
 * verifikat's lines alone, so each of them would open at zero: an ordinary
 * event on the first day marked as the IB (#5524). Empty for a year with
 * nothing before it. The rule lives in the database
 * (opening_balance_accounts_left_out), which "Märk som IB" asks too.
 *
 * Throws on a failed read so callers fail closed.
 */
export async function accountsOpeningBalanceLeavesOut(
  supabase: SupabaseClient,
  companyId: string,
  periodStart: string,
  accounts: string[],
): Promise<string[]> {
  const { data, error } = await supabase.rpc('opening_balance_accounts_left_out', {
    p_company_id: companyId,
    p_period_start: periodStart,
    p_accounts: accounts,
  })
  if (error) throw new Error(error.message)
  return ((data ?? []) as Array<{ account_number: string }>).map((row) => row.account_number).sort()
}

/**
 * The accounts a verifikat already marked as the year's IB leaves out, when
 * the mark can be taken away (unmark_entry_as_opening_balance). Empty for a
 * year's real IB, which is corrected instead. Throws on a failed read.
 */
export async function markedOpeningBalanceLeavesOut(
  supabase: SupabaseClient,
  companyId: string,
  entryId: string,
): Promise<string[]> {
  const { data, error } = await supabase.rpc('marked_opening_balance_left_out', {
    p_company_id: companyId,
    p_entry_id: entryId,
  })
  if (error) throw new Error(error.message)
  return ((data ?? []) as Array<{ account_number: string }>).map((row) => row.account_number).sort()
}

const NAMED_ACCOUNTS = 10

/** "1930, 2081 och 3 till": the accounts an IB leaves out, a long list cut short. */
export function leftOutAccountsText(accounts: string[]): string {
  const rest = accounts.length - NAMED_ACCOUNTS
  return rest > 0 ? `${accounts.slice(0, NAMED_ACCOUNTS).join(', ')} och ${rest} till` : accounts.join(', ')
}

/** Swedish refusal of gnubok_create_voucher's is_opening_balance for a verifikat that is not the whole IB. */
export function leavesAccountsOutMessage(accounts: string[]): string {
  return (
    `Räkenskapsåret öppnar med saldon på konton som verifikationen inte har med: ${leftOutAccountsText(accounts)}. ` +
    'Ett år öppnar bara med raderna i sin ingående balans, så de kontona skulle börja på noll. ' +
    'Är det en händelse på årets första dag: bokför den som en vanlig verifikation utan is_opening_balance, saldona från året före följer med av sig själva. ' +
    'Är det årets hela ingående balans från ett annat system: lägg in den med gnubok_set_opening_balances_manual.'
  )
}
