/**
 * A byrå's check of a client in Bolagsverket's registers, for its
 * kundkännedom (public.byra_client_register_checks): read the registers, keep
 * what they said, and read the checks back. The search in the register of
 * beneficial owners is the least the act asks of the byrå (Lag 2017:630
 * 3 kap. 8 §), and it keeps it for five years (5 kap. 3 §).
 *
 * A check is written by the service role, from what the register answered:
 * nothing the browser sends reaches it. It is read on the person's own
 * session, so the table's RLS decides who reaches which client. A record of
 * kundkännedom links to the latest check by itself (byra_client_kyc_guard).
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { checkRateLimit } from '@/lib/auth/rate-limit-http'
import { isMissingTableError } from '@/lib/bookkeeping/business-event-link'
import { effectiveOrgNumber } from '@/lib/company/org-number'
import { fetchRegisterFacts, type RegisterFacts } from '@/lib/company-lookup/register-facts'
import type { RegistryUnavailableReason } from '@/lib/company-lookup/types'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { isLegalPersonOrgNumber, orgNumberKey } from '@/lib/invariants/org-number'
import type { KycRegisterCheck, RegisterCheckAnswer } from './kyc-fields'
import { reserveRegisterRead } from './register-allowance'

/**
 * How long a check is reused before the registers can be read again for a new
 * assessment. Inside the 30 days byra_client_kyc_guard links a check for, so
 * one that is reused is also linked.
 */
export const REGISTER_CHECK_FRESH_DAYS = 28

interface Scope {
  teamId: string
  companyId: string
}

// A read that gives no answer is counted too (./register-allowance): two
// tries a day per client, so one that fails does not use up the byrå's reads.
const ASKS_PER_CLIENT = { maxRequests: 2, windowMs: 24 * 60 * 60_000 }

/** Takes one of the day's asks about the client, whoever asks: false when they are used. */
export async function registerAskAllowed(scope: Scope): Promise<boolean> {
  return (await checkRateLimit({ prefix: 'kyc:register-check', identifier: `${scope.teamId}:${scope.companyId}`, ...ASKS_PER_CLIENT })).ok
}

interface CheckRow {
  id: string
  org_number: string
  facts: RegisterFacts
  checked_at: string
}

const CHECK_COLUMNS = 'id, org_number, facts, checked_at'

function toCheck(row: CheckRow): KycRegisterCheck {
  return { id: row.id, facts: row.facts, checked_on: todayIsoStockholm(new Date(row.checked_at)) }
}

function isFresh(row: CheckRow, orgNumber: string, now: Date): boolean {
  return row.org_number === orgNumber && now.getTime() - new Date(row.checked_at).getTime() < REGISTER_CHECK_FRESH_DAYS * 24 * 60 * 60 * 1000
}

/**
 * The number the registers know the client by, ten digits, or null: a company
 * without a number, or an enskild firma, whose number is the owner's
 * personnummer and which has no beneficial owner to register. Service role:
 * the caller has cleared the client.
 */
async function registerNumber(service: Pick<SupabaseClient, 'from'>, companyId: string): Promise<string | null> {
  const [company, settings] = await Promise.all([
    service.from('companies').select('org_number').eq('id', companyId).maybeSingle(),
    service.from('company_settings').select('org_number').eq('company_id', companyId).maybeSingle(),
  ])
  if (company.error) throw new Error(`companies read failed: ${company.error.message}`)
  if (settings.error) throw new Error(`company_settings read failed: ${settings.error.message}`)
  const number = effectiveOrgNumber(
    (settings.data as { org_number?: string | null } | null)?.org_number,
    (company.data as { org_number?: string | null } | null)?.org_number,
  )
  return isLegalPersonOrgNumber(number) ? orgNumberKey(number) : null
}

async function latestCheckRow(supabase: SupabaseClient, scope: Scope): Promise<CheckRow | null> {
  const { data, error } = await supabase
    .from('byra_client_register_checks')
    .select(CHECK_COLUMNS)
    .eq('team_id', scope.teamId)
    .eq('company_id', scope.companyId)
    .order('checked_at', { ascending: false })
    .order('id', { ascending: false })
    .limit(1)
  if (error) {
    // The code shipped before its migration: no check yet.
    if (isMissingTableError(error)) return null
    throw new Error(`byra_client_register_checks read failed: ${error.message}`)
  }
  return ((data ?? []) as CheckRow[])[0] ?? null
}

/** The client's latest check, and whether the registers can be read for a new assessment. */
export async function loadRegisterCheck(
  supabase: SupabaseClient,
  service: Pick<SupabaseClient, 'from'>,
  scope: Scope,
  now: Date = new Date(),
): Promise<{ check: KycRegisterCheck | null; due: boolean }> {
  const [row, orgNumber] = await Promise.all([latestCheckRow(supabase, scope), registerNumber(service, scope.companyId)])
  return { check: row ? toCheck(row) : null, due: orgNumber !== null && !(row && isFresh(row, orgNumber, now)) }
}

/**
 * The check each of these records rests on, by record id. A missing column or
 * table (code before its migration) reads as none.
 */
export async function loadLinkedRegisterChecks(supabase: SupabaseClient, scope: Scope, recordIds: readonly string[]): Promise<Map<string, KycRegisterCheck>> {
  const linked = new Map<string, KycRegisterCheck>()
  if (recordIds.length === 0) return linked
  const links = await supabase
    .from('byra_client_kyc')
    .select('id, register_check_id')
    .eq('team_id', scope.teamId)
    .eq('company_id', scope.companyId)
    .not('register_check_id', 'is', null)
  if (links.error) {
    if (links.error.code === '42703') return linked
    throw new Error(`byra_client_kyc read failed: ${links.error.message}`)
  }
  const rows = (links.data ?? []) as { id: string; register_check_id: string | null }[]
  if (!rows.some((r) => r.register_check_id)) return linked
  const checks = await supabase.from('byra_client_register_checks').select(CHECK_COLUMNS).eq('team_id', scope.teamId).eq('company_id', scope.companyId)
  if (checks.error) throw new Error(`byra_client_register_checks read failed: ${checks.error.message}`)
  const byId = new Map(((checks.data ?? []) as CheckRow[]).map((c) => [c.id, toCheck(c)]))
  const wanted = new Set(recordIds)
  for (const row of rows) {
    const check = row.register_check_id ? byId.get(row.register_check_id) : undefined
    if (check && wanted.has(row.id)) linked.set(row.id, check)
  }
  return linked
}

export type RegisterCheckResult = RegisterCheckAnswer | { status: 'unavailable'; reason: RegistryUnavailableReason }

/**
 * Read the registers about the client and keep the answer, or answer a check
 * still fresh without asking again. A read is taken from the byrå's allowance
 * first. `supabase` is the caller's session, which the route has cleared to
 * write for the client, or the service role where the caller is a client link
 * whose sender is cleared (connect-link/register-read.ts); `service` counts the
 * read and writes the check.
 */
export async function runRegisterCheck(
  supabase: SupabaseClient,
  service: Pick<SupabaseClient, 'from' | 'rpc'>,
  scope: Scope,
  userId: string,
  now: Date = new Date(),
): Promise<RegisterCheckResult> {
  const orgNumber = await registerNumber(service, scope.companyId)
  if (!orgNumber) return { status: 'not_applicable' }
  const latest = await latestCheckRow(supabase, scope)
  if (latest && isFresh(latest, orgNumber, now)) return { status: 'checked', check: toCheck(latest) }

  const read = await reserveRegisterRead(service, scope.teamId, now)
  if (!read.ok) return read.scope === 'team' ? { status: 'limit_reached', ...read.limit } : { status: 'unavailable', reason: 'rate_limited' }
  const answer = await fetchRegisterFacts(orgNumber, { purpose: 'kyc' })
  if (answer.status !== 'found') return answer
  const { data, error } = await service
    .from('byra_client_register_checks')
    .insert({ team_id: scope.teamId, company_id: scope.companyId, org_number: orgNumber, facts: answer.facts, checked_by: userId })
    .select(CHECK_COLUMNS)
    .single()
  if (error) throw error
  return { status: 'checked', check: toCheck(data as CheckRow) }
}
