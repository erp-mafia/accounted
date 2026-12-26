/**
 * A fiscal year whose underlag are still being fetched from the previous
 * program (lib/providers/underlag-fetch.ts) is not locked or closed. One
 * refusal for every path that would: lockPeriod and klarmarkera in
 * period-service.ts, the year-end readiness check, and MCP staging.
 *
 * Refused, not warned about: the fetch ends on its own, and until it does
 * nobody can tell which files a lock would leave out. Such a file is brought
 * in only by opening the year and making the whole fetch again. Never for
 * good: a fetch nobody carries on, or that has gone silent, holds nothing.
 *
 * closePeriod asks nothing here: it takes a year that is locked already, and
 * a locked year refuses the files whether it is closed or not.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { previousSystemEntries } from '@/lib/bookkeeping/imported-entries'
import { UNDERLAG_FETCH } from '@/lib/composition/underlag-fetch'
import { dbError } from '@/lib/errors/db-error'
import { getErrorEntry } from '@/lib/errors/structured-errors'
import { userFacing } from '@/lib/errors/user-facing'
import type { ModuleId } from '@/lib/modules/manifest'
import type { UnderlagFetch } from '@/lib/providers/underlag-fetch'

/**
 * The ledger's question to the migration: are the underlag of this company
 * still on their way? The answer is wired in lib/composition/underlag-fetch.ts,
 * so the ledger imports no provider code.
 */
export interface UnderlagFetchSource {
  /** The module that owns the code behind the answer (lib/modules/manifest.ts). */
  readonly module: ModuleId
  /** Where the fetch stands, or null when there is none to wait for. Throws when it could not be read. */
  read(supabase: SupabaseClient, companyId: string): Promise<UnderlagFetch | null>
}

/** Structured code for locking or closing a year whose underlag are still on their way. */
export const PERIOD_UNDERLAG_FETCH_UNFINISHED = 'PERIOD_UNDERLAG_FETCH_UNFINISHED'

const WORDING = {
  lock: { refused: 'låsas', retry: 'Lås året' },
  mark_closed: { refused: 'markeras som avslutat', retry: 'Markera året som avslutat' },
  year_end: { refused: 'stängas med bokslut', retry: 'Gör bokslutet' },
} as const

export type UnderlagHoldAction = keyof typeof WORDING

interface HeldYear {
  name: string
  period_start: string
  period_end: string
}

const COUNT = new Intl.NumberFormat('sv-SE')

/** The Swedish refusal: which year, why, how far the fetch has come, and when to try again. */
export function underlagFetchMessage(periodName: string, fetch: UnderlagFetch, action: UnderlagHoldAction): string {
  const underlag = `Underlagen från ${fetch.providerName} hämtas`
  const underway = fetch.state === 'expected'
    ? `${underlag} strax, av sig själva`
    : fetch.total > 0
      ? `${underlag} just nu, ${COUNT.format(fetch.scanned)} av ${COUNT.format(fetch.total)} filer är genomgångna`
      : `${underlag} just nu`
  return (
    `${periodName} kan inte ${WORDING[action].refused} än. ${underway}, ` +
    `och ett låst eller stängt år tar inte emot fler underlag. ${WORDING[action].retry} när hämtningen är klar.`
  )
}

/**
 * The fetch that holds the year, or null. Only a year with verifikat from the
 * previous program waits: a fetched file goes on one of those, never on a
 * verifikat booked here. Throws when it could not be read, so no door locks a
 * year on an answer it did not get.
 */
export async function underlagFetchHolding(
  supabase: SupabaseClient,
  companyId: string,
  year: HeldYear,
): Promise<UnderlagFetch | null> {
  const fetch = await UNDERLAG_FETCH.read(supabase, companyId)
  if (!fetch || fetch.state === 'stopped') return null
  const { count, error } = await previousSystemEntries(supabase, 'id', { count: 'exact', head: true })
    .eq('company_id', companyId)
    .gte('entry_date', year.period_start)
    .lte('entry_date', year.period_end)
  if (error) throw dbError(error, 'Failed to read whether the year waits for underlag')
  return (count ?? 0) > 0 ? fetch : null
}

/** Refuse to lock or close a year whose underlag are still being fetched. */
export async function assertUnderlagFetched(
  supabase: SupabaseClient,
  companyId: string,
  year: HeldYear,
  action: UnderlagHoldAction,
): Promise<void> {
  const fetch = await underlagFetchHolding(supabase, companyId, year)
  if (!fetch) return
  throw userFacing(
    Object.assign(new Error(underlagFetchMessage(year.name, fetch, action)), {
      code: PERIOD_UNDERLAG_FETCH_UNFINISHED,
      // The registry's way out, with the program the tool has to be asked about.
      remediation: { ...getErrorEntry(PERIOD_UNDERLAG_FETCH_UNFINISHED)?.remediation, args: { provider: fetch.provider } },
    }),
    PERIOD_UNDERLAG_FETCH_UNFINISHED,
  )
}
