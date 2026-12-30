import type { SupabaseClient } from '@supabase/supabase-js'
import { roundOre } from '@/lib/money'
import { resolvePreviousFiscalPeriod } from '@/lib/core/bookkeeping/period-service'
import {
  fileOpeningBalanceByAccount,
  standingOpeningDifference,
  storedOpeningBalances,
  type StandingOpeningDifference,
} from '@/lib/import/sie-continuity'
import type { AccountMapping } from '@/lib/import/types'
import type { OpeningBalanceLine } from './execute-helpers'

/**
 * The ingående balanser a year's SIE file stated, for a year whose import
 * did not book them.
 *
 * A continuation import (the company already had activity before the year)
 * skips the file's #IB: the year's IB follows the prior year's lines
 * instead. The file's statement survives only in the import's sealed
 * manifest (effectiveOpeningBalances, the globally resolved IB set), in
 * source account numbers. When the prior year is later undone, that
 * statement is what the year's IB is booked from (crm#1099).
 */
export interface SIEFileOpeningBalance {
  importId: string
  filename: string
  /** The file's #IB, less what `bookedDifference` already booked of it. */
  lines: OpeningBalanceLine[]
  totalDebit: number
  totalCredit: number
  /** The standing verifikat that took the year from last year's closing balance to this #IB (sie-opening-difference.ts). */
  bookedDifference?: { voucher: string; date: string }
}

interface ImportRow {
  id: string
  filename: string | null
  manifest: unknown
  fiscal_year_start?: string | null
}

/**
 * Maps the stored balances through the import's own approved mappings, the
 * way buildSplitOpeningLines does: an account without a target is skipped,
 * several source accounts on one target are summed. What `standing` moved is
 * in the books already, so the IB is the file's #IB without it: with the
 * whole #IB those balances would count twice.
 */
export function toSIEFileOpeningBalance(
  row: ImportRow,
  standing: StandingOpeningDifference | null = null,
): SIEFileOpeningBalance | null {
  const manifest = (row.manifest ?? {}) as {
    effectiveOpeningBalances?: unknown
    input?: { mappings?: unknown }
  }
  const mappings = Array.isArray(manifest.input?.mappings) ? (manifest.input.mappings as AccountMapping[]) : []
  const byAccount = fileOpeningBalanceByAccount(storedOpeningBalances(manifest.effectiveOpeningBalances), mappings)
  for (const line of standing?.lines ?? []) {
    const booked = Number(line.debit_amount) - Number(line.credit_amount)
    byAccount.set(line.account_number, roundOre((byAccount.get(line.account_number) ?? 0) - booked))
  }

  const lines: OpeningBalanceLine[] = [...byAccount]
    .filter(([, amount]) => amount !== 0)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([account_number, amount]) => ({
      account_number,
      debit_amount: amount > 0 ? amount : 0,
      credit_amount: amount < 0 ? roundOre(-amount) : 0,
    }))
  if (lines.length === 0) return null

  return {
    importId: row.id,
    filename: row.filename ?? '',
    lines,
    totalDebit: roundOre(lines.reduce((sum, line) => sum + line.debit_amount, 0)),
    totalCredit: roundOre(lines.reduce((sum, line) => sum + line.credit_amount, 0)),
    ...(standing ? { bookedDifference: { voucher: standing.voucher, date: standing.date } } : {}),
  }
}

/**
 * Whether the year just before `periodStart` holds live bokföring again: a
 * posted verifikat in it that is not a storno (an undone import leaves only
 * reversed originals and their stornos). The review that offers the file's
 * IB is raised when that year's import is undone, and a later import of the
 * same year leaves it open when this year has no IB verifikat. The year then
 * opens on the year before's utgående balanser again, as a continuation
 * import leaves it, so booking the file's #IB on top would open it on other
 * balances than the year before closed on (ÅRL 2 kap. kontinuitet; PH 193).
 */
export async function previousYearHasBookkeeping(
  supabase: SupabaseClient,
  companyId: string,
  periodStart: string,
): Promise<boolean> {
  const previous = await resolvePreviousFiscalPeriod<{ id: string; period_end: string }>(
    supabase,
    companyId,
    { period_start: periodStart },
    'id, period_end',
  )
  if (!previous) return false

  const { data, error } = await supabase
    .from('journal_entries')
    .select('id')
    .eq('company_id', companyId)
    .eq('fiscal_period_id', previous.id)
    .eq('status', 'posted')
    .neq('source_type', 'storno')
    .limit(1)
  if (error) throw error
  return ((data as unknown[] | null) ?? []).length > 0
}

/**
 * The latest completed import of the year, read for its stored IB. A mailed
 * SIE file's import is never it: it books no ingående balans
 * (lib/import/sie-mail-proposal.ts), and a register mailing every day would
 * otherwise stand in front of the year's own file.
 */
export async function readSIEFileOpeningBalance(
  supabase: SupabaseClient,
  companyId: string,
  fiscalPeriodId: string,
): Promise<SIEFileOpeningBalance | null> {
  const { data, error } = await supabase
    .from('sie_imports')
    .select('id, filename, manifest, fiscal_year_start')
    .eq('company_id', companyId)
    .eq('fiscal_period_id', fiscalPeriodId)
    .eq('job_kind', 'import')
    .eq('job_state', 'completed')
    .eq('mailed_file', false)
    .order('created_at', { ascending: false })
    .limit(1)
  if (error) throw error
  const row = (data as ImportRow[] | null)?.[0]
  if (!row) return null
  const standing = row.fiscal_year_start ? await standingOpeningDifference(supabase, companyId, row.fiscal_year_start) : null
  return toSIEFileOpeningBalance(row, standing)
}
