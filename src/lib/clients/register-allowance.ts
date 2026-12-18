/**
 * How many clients a byrå may read in Bolagsverket's registers for its
 * kundkännedom in one quota cycle. Each read is paid for, so the allowance
 * follows the clients the byrå really has: a few to start with, and one more
 * for each client whose firmatecknare has identified with BankID on the
 * byrå's connect link (public.client_connect_identities). Adding companies to
 * the team earns nothing, and no byrå goes past the ceiling.
 *
 * A read is counted before the registers are asked, also when they then give
 * no answer, so a lookup that keeps failing cannot cost more than the
 * allowance. The count and its check are one transaction
 * (reserve_external_call), one row per team and cycle.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { KYC_CALLS_PER_READ, ticBudgetCaps, ticCapFreesOn, ticCycleStart } from '@/lib/tic-budget/budget'
import type { RegisterLimit } from './kyc-fields'

const PROVIDER = 'kyc_reads'

export type RegisterReadReservation =
  | { ok: true }
  /** The byrå's own reads are used. */
  | { ok: false; scope: 'team'; limit: RegisterLimit }
  /** The reads every byrå shares are used. */
  | { ok: false; scope: 'pool' }

/** The team's live clients whose firmatecknare identified with BankID on its connect link. */
async function clientsIdentified(service: Pick<SupabaseClient, 'from'>, teamId: string): Promise<number> {
  const rows = await fetchAllRows<{ company_id: string }>(({ from, to }) =>
    service
      .from('client_connect_identities')
      .select('company_id, companies!inner(team_id, archived_at)')
      .eq('team_id', teamId)
      .eq('signatory', true)
      .eq('companies.team_id', teamId)
      .is('companies.archived_at', null)
      .order('id')
      .range(from, to),
  )
  return new Set(rows.map((r) => r.company_id)).size
}

/**
 * Takes one read for the team, or says why not. Anything but a definite yes
 * is no read: a count that cannot be made throws.
 */
export async function reserveRegisterRead(
  service: Pick<SupabaseClient, 'from' | 'rpc'>,
  teamId: string,
  now: Date = new Date(),
): Promise<RegisterReadReservation> {
  const caps = ticBudgetCaps()
  const ceiling = Math.max(caps.kycReadsPerTeam, caps.kycReadsPerTeamMax)
  const allowance = Math.min(caps.kycReadsPerTeam + (await clientsIdentified(service, teamId)), ceiling)
  const { data, error } = await service.rpc('reserve_external_call', {
    p_provider: PROVIDER,
    p_cycle_start: ticCycleStart(now, caps.cycleResetDay),
    p_purpose: `team_${teamId.replaceAll('-', '')}`,
    p_purpose_cap: allowance,
    // Whole reads only: one that starts has room for all its calls.
    p_total_cap: Math.floor((caps.purpose.kyc ?? caps.total) / KYC_CALLS_PER_READ),
    p_subject: null,
    p_subject_day_cap: null,
  })
  if (error) throw error
  const answer = (data ?? {}) as { ok?: unknown; scope?: unknown }
  if (answer.ok === true) return { ok: true }
  if (answer.scope !== 'purpose') return { ok: false, scope: 'pool' }
  return {
    ok: false,
    scope: 'team',
    limit: { allowance, can_earn: allowance < ceiling, frees_on: ticCapFreesOn('purpose', now, caps.cycleResetDay) },
  }
}
