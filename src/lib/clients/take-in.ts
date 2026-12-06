/**
 * Taking an existing company into a byrå's client list (Ta in befintligt bolag).
 *
 * A customer who already keeps their books in Accounted invites the byrå into
 * their company; the byrå is then a plain member of a company outside its
 * client list. Here the byrå's owner or admin asks the company's owner, and
 * the owner says yes or no in their own company (Inställningar > Medlemmar).
 * On a yes, accept_company_team_transfer moves the company to the byrå team in
 * one transaction: nothing is deleted, and the company's own subscription is
 * not touched. When the byrå person IS the company's owner (a consultant's own
 * client company that was created outside the byrå), there is nobody else to
 * ask: the same ask and the same function move it at once (moveOwnCompanyIn).
 *
 * Every read and write here runs on the SERVICE client: the asks are service
 * role only (company_team_transfer_requests), and the owner is never on the
 * byrå's team, so neither side could read the other's rows through RLS. The
 * callers authorize first: the byrå routes check the byrå role, the owner's
 * routes the active company and the owner role.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import { effectiveOrgNumber } from '@/lib/company/org-number'
import { getCompanyTrialEnds } from '@/lib/entitlements/has-capability'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { readInSlices } from '@/lib/supabase/read-in-slices'

/** A company the byrå person belongs to that the byrå can ask to take in. */
export interface TakeInCandidate {
  companyId: string
  name: string
  orgNumber: string | null
  /** This byrå has asked and the owner has not answered yet. */
  pending: boolean
  /** The owner said no to this byrå within TAKE_IN_DECLINE_PAUSE_DAYS: no new ask, and no new mail, until then. */
  declined: boolean
  /**
   * The byrå person is the company's owner: taking it in moves it at once.
   * Such a company is never `pending` or `declined`, since the only one who
   * could answer an ask is the person taking it in.
   */
  ownedByYou: boolean
  /** When the company's trial ends while the trial is all that covers it (CompanyEntitlements.trialEndsAt); null otherwise. */
  trialEndsAt: string | null
}

/** After an owner's no, the same byrå may ask about the company again after this many days. */
export const TAKE_IN_DECLINE_PAUSE_DAYS = 30

/** A byrå's open ask, as the company's owner sees it. */
export interface PendingTakeIn {
  id: string
  teamId: string
  byraName: string
  /** The name of the person who asked, or their address when they have no name. */
  requestedBy: string
  createdAt: string
}

/** `refused`: the owner's own move met accept_company_team_transfer's refusal (the company changed under the list). */
export type TakeInRefusal = 'not_found' | 'pending_elsewhere' | 'declined' | 'refused'

export type TakeInResult =
  | { ok: true; created: boolean; moved: boolean; candidate: TakeInCandidate }
  | { ok: false; reason: TakeInRefusal; message?: string }

interface CompanyRow {
  id: string
  name: string | null
  org_number: string | null
  team_id: string | null
  /** The company's team, embedded on team_id (one row, typed loosely by supabase-js). */
  teams: { kind: string } | { kind: string }[] | null
  /** The caller's own membership (the inner join filters to it). */
  company_members?: { role: string } | { role: string }[] | null
}

/**
 * The companies the byrå person can ask to take in: those they are a member
 * of, not archived, not already this byrå's clients and not another byrå's
 * clients. A company another byrå has an open ask on is left out until its
 * owner answers; one whose owner said no to this byrå lately is marked so.
 */
export async function listTakeInCandidates(
  service: SupabaseClient,
  params: { userId: string; teamId: string },
): Promise<TakeInCandidate[]> {
  const { userId, teamId } = params
  const companies = await fetchAllRows<CompanyRow>(({ from, to }) =>
    service
      .from('companies')
      .select('id, name, org_number, team_id, teams:team_id(kind), company_members!inner(user_id, role)')
      .eq('company_members.user_id', userId)
      .is('archived_at', null)
      .or(`team_id.is.null,team_id.neq.${teamId}`)
      .order('id', { ascending: true })
      .range(from, to),
  )
  const teamKind = (c: CompanyRow) => (Array.isArray(c.teams) ? c.teams[0]?.kind : c.teams?.kind)
  const ownRole = (c: CompanyRow) => (Array.isArray(c.company_members) ? c.company_members[0]?.role : c.company_members?.role)
  const open = companies.filter((c) => teamKind(c) !== 'byra')
  if (open.length === 0) return []
  const ids = open.map((c) => c.id)

  const [settings, asks, trialEnds] = await Promise.all([
    readInSlices<{ company_id: string; company_name: string | null; org_number: string | null }>(ids, (slice) =>
      service.from('company_settings').select('company_id, company_name, org_number').in('company_id', slice),
    ),
    // The open asks, anyone's, and this byrå's recent noes.
    readInSlices<{ company_id: string; team_id: string; requested_by: string; status: string; decided_at: string | null }>(ids, (slice) =>
      service
        .from('company_team_transfer_requests')
        .select('company_id, team_id, requested_by, status, decided_at')
        .or(`status.eq.pending,and(status.eq.declined,team_id.eq.${teamId})`)
        .in('company_id', slice),
    ),
    getCompanyTrialEnds(service, open.map((c) => ({ companyId: c.id, teamId: c.team_id }))),
  ])
  if (settings.error) throw new Error(`take-in settings read failed: ${settings.error.message}`)
  if (asks.error) throw new Error(`take-in requests read failed: ${asks.error.message}`)

  const settingsByCompany = new Map(settings.data.map((s) => [s.company_id, s]))
  const askByCompany = new Map(asks.data.filter((a) => a.status === 'pending').map((a) => [a.company_id, a.team_id]))
  const pauseStart = declinePauseStart().getTime()
  // This byrå's open asks made by someone who no longer runs the byrå: the
  // owner can never accept them (accept_company_team_transfer refuses), so
  // they count as not asked, and the next ask makes the open one the caller's.
  const staleHere = await staleAsks(
    service,
    teamId,
    asks.data.filter((a) => a.status === 'pending' && a.team_id === teamId),
  )
  const declinedHere = new Set(
    asks.data
      .filter((a) => a.status === 'declined' && a.team_id === teamId && a.decided_at !== null && new Date(a.decided_at).getTime() >= pauseStart)
      .map((a) => a.company_id),
  )

  return open
    .filter((c) => {
      const askedBy = askByCompany.get(c.id)
      return askedBy === undefined || askedBy === teamId
    })
    .map((c) => {
      const s = settingsByCompany.get(c.id)
      const ownedByYou = ownRole(c) === 'owner'
      return {
        companyId: c.id,
        name: s?.company_name?.trim() || c.name?.trim() || '',
        orgNumber: effectiveOrgNumber(s?.org_number, c.org_number),
        pending: !ownedByYou && askByCompany.get(c.id) === teamId && !staleHere.has(c.id),
        declined: !ownedByYou && !askByCompany.has(c.id) && declinedHere.has(c.id),
        ownedByYou,
        trialEndsAt: trialEnds.get(c.id) ?? null,
      }
    })
    .sort((a, b) => a.name.localeCompare(b.name, 'sv'))
}

/** What the client list says about the companies outside it (takeInNotice). */
export interface TakeInNotice {
  /** The candidates the byrå can act on now: not waiting on their owner, not refused lately. */
  count: number
  /** The soonest trial end among them; null when none of them is on a trial. */
  soonestTrialEndsAt: string | null
}

/** The notice for the client list from the candidates; null when there is nothing to take in. */
export function takeInNotice(candidates: readonly TakeInCandidate[]): TakeInNotice | null {
  const open = candidates.filter((c) => !c.pending && !c.declined)
  if (open.length === 0) return null
  let soonest: string | null = null
  for (const c of open) {
    if (c.trialEndsAt && (soonest === null || new Date(c.trialEndsAt).getTime() < new Date(soonest).getTime())) soonest = c.trialEndsAt
  }
  return { count: open.length, soonestTrialEndsAt: soonest }
}

/**
 * The byrå asks to take in one company. The company must be one of the
 * caller's candidates. Asking again while this byrå's ask is open answers
 * `created: false` and changes nothing, so the owner is not mailed twice.
 * A company the caller owns moves at once (`moved: true`, nobody is mailed).
 */
export async function requestTakeIn(
  service: SupabaseClient,
  params: { userId: string; teamId: string; companyId: string },
): Promise<TakeInResult> {
  const { userId, teamId, companyId } = params
  const candidates = await listTakeInCandidates(service, { userId, teamId })
  const candidate = candidates.find((c) => c.companyId === companyId)
  if (!candidate) {
    // Another byrå's open ask hides the company from the list; say so rather than "not found".
    const { data: other, error } = await service
      .from('company_team_transfer_requests')
      .select('id')
      .eq('company_id', companyId)
      .eq('status', 'pending')
      .neq('team_id', teamId)
      .limit(1)
    if (error) throw new Error(`take-in request read failed: ${error.message}`)
    const isMember = await isCompanyMember(service, companyId, userId)
    return { ok: false, reason: isMember && (other ?? []).length > 0 ? 'pending_elsewhere' : 'not_found' }
  }
  if (candidate.ownedByYou) return moveOwnCompanyIn(service, { userId, teamId, companyId, candidate })
  if (candidate.pending) return { ok: true, created: false, moved: false, candidate }
  if (candidate.declined) return { ok: false, reason: 'declined' }

  const { error } = await service
    .from('company_team_transfer_requests')
    .insert({ company_id: companyId, team_id: teamId, requested_by: userId })
  const asked = { ...candidate, pending: true, declined: false }
  if (error) {
    // The one-pending index: an ask is open on the company.
    if ((error as { code?: string }).code === '23505') return settleOpenAsk(service, { userId, teamId, companyId, asked })
    throw new Error(`take-in request insert failed: ${error.message}`)
  }
  return { ok: true, created: true, moved: false, candidate: asked }
}

/**
 * The caller owns the company and runs the byrå, so there is nobody else to
 * ask: the company moves now. It goes through an ask and
 * accept_company_team_transfer exactly like an owner's yes in the company,
 * so the trail (who asked, who decided, when) reads the same either way and
 * the function's checks (owner, byrå, not another byrå's client) still hold.
 */
async function moveOwnCompanyIn(
  service: SupabaseClient,
  params: { userId: string; teamId: string; companyId: string; candidate: TakeInCandidate },
): Promise<TakeInResult> {
  const { userId, companyId, candidate } = params
  const ask = await openOwnAsk(service, params)
  if ('reason' in ask) return { ok: false, reason: ask.reason }
  const decided = await decideTakeIn(service, { requestId: ask.id, companyId, userId, decision: 'accept' })
  if (!decided.ok) return { ok: false, reason: 'refused', message: decided.message }
  return { ok: true, created: false, moved: true, candidate: { ...candidate, pending: false, declined: false } }
}

/**
 * The ask the owner's move answers: this byrå's open one when there is one
 * (the owner's own earlier ask, or a colleague's), else a new one by the
 * owner. An open ask left by someone who no longer runs the byrå becomes the
 * owner's, since accept_company_team_transfer refuses an asker who left.
 */
async function openOwnAsk(
  service: SupabaseClient,
  params: { userId: string; teamId: string; companyId: string },
): Promise<{ id: string } | { reason: 'pending_elsewhere' }> {
  const { userId, teamId, companyId } = params
  const { data: created, error } = await service
    .from('company_team_transfer_requests')
    .insert({ company_id: companyId, team_id: teamId, requested_by: userId })
    .select('id')
    .single()
  if (!error) return { id: (created as { id: string }).id }
  // The one-pending index: an ask is open on the company.
  if ((error as { code?: string }).code !== '23505') throw new Error(`take-in request insert failed: ${error.message}`)

  const { data, error: readError } = await service
    .from('company_team_transfer_requests')
    .select('id, team_id, requested_by')
    .eq('company_id', companyId)
    .eq('status', 'pending')
    .maybeSingle()
  if (readError) throw new Error(`take-in request read failed: ${readError.message}`)
  const open = data as { id: string; team_id: string; requested_by: string } | null
  if (!open || open.team_id !== teamId) return { reason: 'pending_elsewhere' }
  if (open.requested_by !== userId) {
    const stale = await staleAsks(service, teamId, [{ company_id: companyId, requested_by: open.requested_by }])
    if (stale.has(companyId)) {
      const { error: takeError } = await service
        .from('company_team_transfer_requests')
        .update({ requested_by: userId })
        .eq('id', open.id)
        .eq('status', 'pending')
        .eq('requested_by', open.requested_by)
      if (takeError) throw new Error(`take-in request update failed: ${takeError.message}`)
    }
  }
  return { id: open.id }
}

/**
 * The insert met an open ask. Another byrå's waits on the owner. This byrå's
 * own is a colleague's that just landed (nothing more to do), or one made by
 * someone who no longer runs the byrå, which the owner could never accept: it
 * becomes the caller's, and `created` tells the route to mail the owner again.
 */
async function settleOpenAsk(
  service: SupabaseClient,
  params: { userId: string; teamId: string; companyId: string; asked: TakeInCandidate },
): Promise<TakeInResult> {
  const { userId, teamId, companyId, asked } = params
  const { data, error } = await service
    .from('company_team_transfer_requests')
    .select('id, team_id, requested_by')
    .eq('company_id', companyId)
    .eq('status', 'pending')
    .maybeSingle()
  if (error) throw new Error(`take-in request read failed: ${error.message}`)
  const open = data as { id: string; team_id: string; requested_by: string } | null
  if (!open || open.team_id !== teamId) return { ok: false, reason: 'pending_elsewhere' }
  const stale = await staleAsks(service, teamId, [{ company_id: companyId, requested_by: open.requested_by }])
  if (!stale.has(companyId)) return { ok: true, created: false, moved: false, candidate: asked }

  const { data: taken, error: takeError } = await service
    .from('company_team_transfer_requests')
    .update({ requested_by: userId })
    .eq('id', open.id)
    .eq('status', 'pending')
    .eq('requested_by', open.requested_by)
    .select('id')
  if (takeError) throw new Error(`take-in request update failed: ${takeError.message}`)
  return { ok: true, created: (taken ?? []).length > 0, moved: false, candidate: asked }
}

/** The companies among `asks` (this byrå's) whose asker is no longer the byrå's owner or admin. */
async function staleAsks(
  service: SupabaseClient,
  teamId: string,
  asks: Array<{ company_id: string; requested_by: string }>,
): Promise<Set<string>> {
  if (asks.length === 0) return new Set()
  const requesters = [...new Set(asks.map((a) => a.requested_by))]
  const managers = await readInSlices<{ user_id: string }>(requesters, (slice) =>
    service
      .from('team_members')
      .select('user_id')
      .eq('team_id', teamId)
      .in('role', ['owner', 'admin'])
      .in('user_id', slice),
  )
  if (managers.error) throw new Error(`take-in byrå roles read failed: ${managers.error.message}`)
  const running = new Set(managers.data.map((m) => m.user_id))
  return new Set(asks.filter((a) => !running.has(a.requested_by)).map((a) => a.company_id))
}

function declinePauseStart(): Date {
  return new Date(Date.now() - TAKE_IN_DECLINE_PAUSE_DAYS * 24 * 60 * 60 * 1000)
}

async function isCompanyMember(service: SupabaseClient, companyId: string, userId: string): Promise<boolean> {
  const { data, error } = await service
    .from('company_members')
    .select('user_id')
    .eq('company_id', companyId)
    .eq('user_id', userId)
    .maybeSingle()
  if (error) throw new Error(`take-in membership read failed: ${error.message}`)
  return data !== null
}

/** Whether the user is the owner of the company. */
export async function isCompanyOwner(service: SupabaseClient, companyId: string, userId: string): Promise<boolean> {
  const { data, error } = await service
    .from('company_members')
    .select('role')
    .eq('company_id', companyId)
    .eq('user_id', userId)
    .maybeSingle()
  if (error) throw new Error(`take-in owner read failed: ${error.message}`)
  return (data as { role: string } | null)?.role === 'owner'
}

/** The open ask on the company, with the byrå's name and who asked; null when there is none. */
export async function readPendingTakeIn(service: SupabaseClient, companyId: string): Promise<PendingTakeIn | null> {
  const { data, error } = await service
    .from('company_team_transfer_requests')
    .select('id, team_id, requested_by, created_at')
    .eq('company_id', companyId)
    .eq('status', 'pending')
    .maybeSingle()
  if (error) throw new Error(`take-in request read failed: ${error.message}`)
  const row = data as { id: string; team_id: string; requested_by: string; created_at: string } | null
  if (!row) return null

  const [{ data: team, error: teamError }, { data: profile, error: profileError }] = await Promise.all([
    service.from('teams').select('name').eq('id', row.team_id).maybeSingle(),
    service.from('profiles').select('full_name, email').eq('id', row.requested_by).maybeSingle(),
  ])
  if (teamError) throw new Error(`take-in team read failed: ${teamError.message}`)
  if (profileError) throw new Error(`take-in profile read failed: ${profileError.message}`)
  const p = profile as { full_name: string | null; email: string | null } | null
  return {
    id: row.id,
    teamId: row.team_id,
    byraName: (team as { name: string } | null)?.name ?? '',
    requestedBy: p?.full_name?.trim() || p?.email?.trim() || '',
    createdAt: row.created_at,
  }
}

export type TakeInDecisionResult = { ok: true } | { ok: false; reason: 'not_found' | 'not_pending' | 'refused'; message?: string }

/**
 * The owner answers the open ask on their company. A yes moves the company
 * (accept_company_team_transfer checks the owner, the byrå and the company
 * again inside the transaction); a no marks the ask declined. The caller has
 * checked that `companyId` is the active company and the user its owner.
 */
export async function decideTakeIn(
  service: SupabaseClient,
  params: { requestId: string; companyId: string; userId: string; decision: 'accept' | 'decline' },
): Promise<TakeInDecisionResult> {
  const { requestId, companyId, userId, decision } = params
  const { data, error } = await service
    .from('company_team_transfer_requests')
    .select('id, status')
    .eq('id', requestId)
    .eq('company_id', companyId)
    .maybeSingle()
  if (error) throw new Error(`take-in request read failed: ${error.message}`)
  const row = data as { id: string; status: string } | null
  if (!row) return { ok: false, reason: 'not_found' }
  if (row.status !== 'pending') return { ok: false, reason: 'not_pending' }

  if (decision === 'decline') {
    const { data: updated, error: updateError } = await service
      .from('company_team_transfer_requests')
      .update({ status: 'declined', decided_by: userId, decided_at: new Date().toISOString() })
      .eq('id', requestId)
      .eq('status', 'pending')
      .select('id')
    if (updateError) throw new Error(`take-in decline failed: ${updateError.message}`)
    return (updated ?? []).length > 0 ? { ok: true } : { ok: false, reason: 'not_pending' }
  }

  const { error: rpcError } = await service.rpc('accept_company_team_transfer', { p_request_id: requestId, p_user_id: userId })
  if (rpcError) {
    const code = (rpcError as { code?: string }).code
    // The function's own refusals: the ask no longer holds (answered, the byrå
    // person left, the company became another byrå's client) or the caller is
    // not the owner. Anything else is a fault.
    if (code === '22023' || code === '42501' || code === 'P0002') {
      return { ok: false, reason: code === 'P0002' ? 'not_found' : 'refused', message: rpcError.message }
    }
    throw new Error(`take-in accept failed: ${rpcError.message}`)
  }
  return { ok: true }
}
