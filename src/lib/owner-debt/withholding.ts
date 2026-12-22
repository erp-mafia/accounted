/**
 * The month's kontoförd ränta as the arbetsgivardeklaration reports it
 * (FK492 underlag, FK496 skatt), read by the salary run's declaration
 * (lib/salary/agi/generate-declaration.ts).
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { truncateToWholeKronor, roundOre } from '@/lib/money'
import { buildOwnerDebtLedger, loadOwnerDebtEntries } from './ledger'
import { defaultOwnerDebtSettings, readOwnerDebtSettings } from './settings'

export interface CapitalWithholding {
  underlag: number
  tax: number
  /** The verifikat summed, "V12 2026-11-25". */
  refs: string[]
}

function monthEnd(year: number, month: number): string {
  const last = new Date(Date.UTC(year, month, 0)).getUTCDate()
  return `${year}-${String(month).padStart(2, '0')}-${String(last).padStart(2, '0')}`
}

/** The month's kontoförd ränta (booked periods and corrections), or null when there is none. Throws on a failed read. */
export async function capitalWithholdingForPeriod(supabase: SupabaseClient, companyId: string, year: number, month: number, today: string): Promise<CapitalWithholding | null> {
  const settings = (await readOwnerDebtSettings(supabase, companyId)) ?? defaultOwnerDebtSettings(today)
  const first = `${year}-${String(month).padStart(2, '0')}-01`
  const last = monthEnd(year, month)
  const entries = await loadOwnerDebtEntries(supabase, companyId, settings.accounts, last)
  const ledger = buildOwnerDebtLedger(entries, { accounts: settings.accounts, from: first, through: last })
  const inMonth = [...ledger.booked, ...ledger.corrections].filter((c) => c.date >= first && c.date <= last)
  if (inMonth.length === 0) return null
  const gross = roundOre(inMonth.reduce((n, c) => n + c.gross, 0))
  const tax = roundOre(inMonth.reduce((n, c) => n + c.tax, 0))
  return { underlag: truncateToWholeKronor(gross), tax: truncateToWholeKronor(tax), refs: inMonth.map((c) => c.ref) }
}

