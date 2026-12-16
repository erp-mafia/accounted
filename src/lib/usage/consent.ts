/**
 * The charge for use above what a month includes, open for one company
 * (usage_consents). When a company reaches the included amount of a priced
 * kind, the paid action stops. An owner or an admin of a company with a
 * payer opens the charge with the press that states its price: the
 * company's row is written at that price, today's, and the included amount,
 * accepted by that person (requests.ts; bank payments under Fler
 * betalningar, lib/payments/allowance.ts, with its own rule for who opens).
 * It holds, month after month, until the same people turn it off
 * (requests.ts closeUsageCharge) or an operator closes it (revoked_at).
 * Nothing above the included amount is billed without it, and a month is
 * billed when the charge was open at any time in it (readConsentsDuring):
 * what was used while it was on is owed after it is turned off.
 *
 * Any other member and a company without a payer ask instead, and an
 * operator opens the charge by hand, as for a request that came through a
 * door without a person's own press:
 *
 *   insert into usage_consents (company_id, kind, unit_price_ore, included, accepted_by)
 *   values ('<company>', '<kind>', <price in öre>, <included>, '<operator user id>');
 *
 * An open row covers the price it was given at or lower: a price raised
 * since needs a new row. No agent opens a charge, and no API key does.
 *
 * Imports the registry and nothing that reads the payments cap, so the cap
 * (lib/payments/usage.ts) can read it without a cycle.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { isUsageKind, type UsageKind } from './kinds'

export interface UsageConsent {
  kind: UsageKind
  unit_price_ore: number
  included: number
  accepted_by: string | null
  accepted_at: string
}

const CONSENT_COLUMNS = 'company_id, kind, unit_price_ore, included, accepted_by, accepted_at'

type ConsentRow = UsageConsent & { company_id: string }

/** The table not there yet (a deploy a moment before its migration): read as no acceptance. */
const MISSING_TABLE_CODES = new Set(['42P01', 'PGRST205'])

function rowsOf(data: unknown): ConsentRow[] {
  return ((data ?? []) as ConsentRow[]).filter((row) => isUsageKind(row.kind))
}

/** The company's open acceptances, by kind. Throws on a failed read. */
export async function readOpenConsents(db: SupabaseClient, companyId: string): Promise<Map<UsageKind, UsageConsent>> {
  const { data, error } = await db.from('usage_consents').select(CONSENT_COLUMNS).eq('company_id', companyId).is('revoked_at', null)
  if (error && MISSING_TABLE_CODES.has((error as { code?: string }).code ?? '')) return new Map()
  if (error) throw new Error(`usage_consents read failed: ${error.message}`)
  return new Map(rowsOf(data).map((row) => [row.kind, row]))
}

/** Open acceptances for many companies, by company. */
export async function readOpenConsentsByCompany(db: SupabaseClient, companyIds: string[]): Promise<Map<string, Map<UsageKind, UsageConsent>>> {
  const out = new Map<string, Map<UsageKind, UsageConsent>>()
  for (let i = 0; i < companyIds.length; i += 100) {
    const ids = companyIds.slice(i, i + 100)
    const { data, error } = await db.from('usage_consents').select(CONSENT_COLUMNS).in('company_id', ids).is('revoked_at', null)
    if (error) throw new Error(`usage_consents read failed: ${error.message}`)
    for (const row of rowsOf(data)) {
      const byKind = out.get(row.company_id) ?? new Map<UsageKind, UsageConsent>()
      byKind.set(row.kind, row)
      out.set(row.company_id, byKind)
    }
  }
  return out
}

/**
 * The acceptance that held in a period for many companies (the monthly
 * statements), by company: accepted before the period ended, and still open
 * or turned off after it began. Of several for a kind, the one accepted
 * last. A charge turned off on the last day still bills what was used before
 * that, and one opened after the period never bills it.
 */
export async function readConsentsDuring(
  db: SupabaseClient,
  companyIds: string[],
  bounds: { start: string; end: string },
): Promise<Map<string, Map<UsageKind, UsageConsent>>> {
  const out = new Map<string, Map<UsageKind, UsageConsent>>()
  for (let i = 0; i < companyIds.length; i += 100) {
    const ids = companyIds.slice(i, i + 100)
    // Paged: every time a charge is turned on leaves a row. Still open, and turned off after the period began.
    const [open, closed] = await Promise.all([
      fetchAllRows<ConsentRow>(({ from, to }) =>
        db.from('usage_consents').select(CONSENT_COLUMNS).in('company_id', ids).lt('accepted_at', bounds.end).is('revoked_at', null).order('id', { ascending: true }).range(from, to),
      ),
      fetchAllRows<ConsentRow>(({ from, to }) =>
        db.from('usage_consents').select(CONSENT_COLUMNS).in('company_id', ids).lt('accepted_at', bounds.end).gt('revoked_at', bounds.start).order('id', { ascending: true }).range(from, to),
      ),
    ])
    for (const row of rowsOf([...open, ...closed])) {
      const byKind = out.get(row.company_id) ?? new Map<UsageKind, UsageConsent>()
      const held = byKind.get(row.kind)
      if (!held || Date.parse(held.accepted_at) < Date.parse(row.accepted_at)) byKind.set(row.kind, row)
      out.set(row.company_id, byKind)
    }
  }
  return out
}

/** Times a company may turn the charge for one kind on in a day: each time leaves a row and mails people. */
export const USAGE_CHARGE_ON_PER_DAY = 5

/** What the person reads when the day's times are used. */
export const USAGE_CHARGE_TOO_OFTEN_SV = 'Det här har slagits på många gånger i dag. Försök igen i morgon.'

/** Whether the company has turned the charge for the kind on as often as a day allows. Throws on a failed read. */
export async function usageChargeTurnedOnTooOften(db: SupabaseClient, companyId: string, kind: UsageKind, now: Date): Promise<boolean> {
  const since = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString()
  const { count, error } = await db
    .from('usage_consents')
    .select('id', { count: 'exact', head: true })
    .eq('company_id', companyId)
    .eq('kind', kind)
    .gte('accepted_at', since)
  if (error) throw new Error(`usage_consents count failed: ${error.message}`)
  return (count ?? 0) >= USAGE_CHARGE_ON_PER_DAY
}

/**
 * Whether an acceptance covers the kind at today's price for the company
 * (kinds.ts unitPriceOreFor): passed in, since for some kinds it depends on
 * the company.
 */
export function consentCovers(consent: UsageConsent | undefined, kind: UsageKind, price: number | null): boolean {
  return !!consent && price !== null && price > 0 && consent.unit_price_ore >= price
}
