import type { SupabaseClient } from '@supabase/supabase-js'
import { createLogger } from '@/lib/logger'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { ID_READ_CHUNK } from '@/lib/supabase/read-in-slices'
import { chunk } from '@/lib/utils'
import { getSkatteverketEnvironment, type SkvAuth } from './api-client'
import { getSystemAuthMode, isSystemAuthConfigured } from './system-auth/config'
import {
  getConnection,
  getConnectionOrThrow,
  keepRowsOnCurrentOrgNumber,
  keepRowsOnCurrentOrgNumberOrThrow,
  type SkvBehorighet,
  type SkvEnvironment,
} from './connection-store'

const log = createLogger('skatteverket-resolve-auth')

/**
 * Auth resolution for READ paths (skattekonto sync, kvittens polling, moms
 * inlamnat/beslutat checks, the skattekonto page's connected check).
 *
 * Preference order:
 *   1. System credentials, when SKATTEVERKET_SYSTEM_AUTH_MODE=on, the system
 *      flow is configured, and the company's connection row shows the
 *      required behorighet as granted for the current environment.
 *   2. A user token connected to the company. Token rows are per
 *      (user_id, company_id), so a company can hold one row per member who
 *      ran the BankID consent. The caller's own row is preferred when it
 *      exists; otherwise the most recently issued active row for the company
 *      is used. That is what lets member B read data member A connected
 *      (issue #1673): the fetched skattekonto/declaration data belongs to
 *      the company, not to the person who happened to press "Anslut". The
 *      connection itself belongs to the person who made it, so a row serves
 *      only while its owner is still a member (keepRowsOfCurrentMembers).
 *
 * Who may read: any member of the company. Membership is enforced upstream
 * (the extension dispatcher resolves ctx.companyId from the caller's own
 * memberships, and the token table's SELECT policy is company-scoped), so no
 * extra role check is added here. Reads never move the row: refresh writes
 * go back to the token owner's row (auth.userId is the owner, not the
 * caller).
 *
 * Write paths (moms utkast/las, AGI submit/spara/granskningsunderlag) stay
 * hard-wired to user mode with the CALLER's own token: the personal flow
 * needs no ombud grant and the BankID signing step is personal by nature.
 * Connect/disconnect likewise only touch the caller's own row.
 *
 * Retiring user-token reads later (the full ombud switch) is a policy change
 * inside this function only.
 */

export function currentSkvEnvironment(): SkvEnvironment {
  return getSkatteverketEnvironment() === 'prod' ? 'production' : 'test'
}

export type ResolvedReadAuth =
  | {
      ok: true
      auth: SkvAuth
      source: 'system' | 'user'
      /** The token-owning user (notification recipient); null in pure system mode. */
      tokenUserId: string | null
    }
  | { ok: false; reason: 'no_token' | 'needs_reconsent' }

/**
 * True when the company's connection row has the behorighet granted AND the
 * company still answers for the org number the grant was verified on (see
 * keepRowsOnCurrentOrgNumber).
 */
export async function hasVerifiedGrant(
  companyId: string,
  behorighet: SkvBehorighet
): Promise<boolean> {
  return verifiedGrant(companyId, behorighet, 'no_grant')
}

/**
 * On a failed read, authorisation answers 'no_grant' (fails closed); the
 * connection health check answers 'throw', since "could not check" is not
 * "not connected" there.
 */
async function verifiedGrant(
  companyId: string,
  behorighet: SkvBehorighet,
  onFailedRead: 'no_grant' | 'throw'
): Promise<boolean> {
  const connection =
    onFailedRead === 'throw'
      ? await getConnectionOrThrow(companyId, currentSkvEnvironment())
      : await getConnection(companyId, currentSkvEnvironment())
  if (!connection) return false
  const grant =
    behorighet === 'lasombud' ? connection.lasombud_status : connection.moms_ombud_status
  if (grant !== 'granted' || !['verified', 'partial'].includes(connection.status)) return false
  const kept =
    onFailedRead === 'throw'
      ? await keepRowsOnCurrentOrgNumberOrThrow([connection])
      : await keepRowsOnCurrentOrgNumber([connection])
  return kept.length === 1
}

/** System (ombud) reads are switched on and configured in this deployment. */
export function isSystemReadActive(): boolean {
  return getSystemAuthMode() === 'on' && isSystemAuthConfigured()
}

/**
 * The company's background reads run on Accounted's ombud credentials, so a
 * dead personal BankID session is no reason to ask anyone to log in again.
 * One definition for resolveReadAuth, /status, the agent briefing and core's
 * Hem and notice surfaces (through the extension's page services).
 */
export async function hasOmbudReadAccess(companyId: string): Promise<boolean> {
  return isSystemReadActive() && (await hasVerifiedGrant(companyId, 'lasombud'))
}

/** hasOmbudReadAccess that throws on a failed read instead of answering false: for the connection health. */
export async function hasOmbudReadAccessOrThrow(companyId: string): Promise<boolean> {
  return isSystemReadActive() && (await verifiedGrant(companyId, 'lasombud', 'throw'))
}

export async function resolveReadAuth(
  supabase: SupabaseClient,
  companyId: string,
  opts: { requires: SkvBehorighet; userId?: string }
): Promise<ResolvedReadAuth> {
  if (isSystemReadActive()) {
    if (await hasVerifiedGrant(companyId, opts.requires)) {
      return {
        ok: true,
        auth: { mode: 'system' },
        source: 'system',
        tokenUserId:
          opts.userId ?? (await findCompanyTokenUser(supabase, companyId))?.userId ?? null,
      }
    }
  }

  return resolveUserReadAuth(supabase, companyId, { userId: opts.userId })
}

/**
 * The user-token half of resolveReadAuth, for reads no ombud role covers.
 * AGI kvittens reads (arbetsgivardeklaration hantera redovisningsperiod) need
 * "Registreringsombud arbetsgivardeklaration", which Accounted neither asks
 * companies for nor tracks, so they always run on a member's own token. Routing
 * them through the lasombud grant would send a skattekonto credential to the
 * AGI API, and its 403 would then revoke the skattekonto grant.
 */
export async function resolveUserReadAuth(
  supabase: SupabaseClient,
  companyId: string,
  opts: { userId?: string; exceptUserIds?: readonly string[] } = {}
): Promise<ResolvedReadAuth> {
  // The caller's own token wins when it exists; any other member's active
  // token serves otherwise. Passing userId no longer short-circuits to "the
  // caller's row or nothing": a member who never connected used to resolve
  // to their own missing row and see NOT_CONNECTED for a company that is
  // connected (#1673).
  const token = await findCompanyTokenUser(supabase, companyId, {
    preferUserId: opts.userId,
    exceptUserIds: opts.exceptUserIds,
  })
  if (!token) return { ok: false, reason: 'no_token' }
  if (token.needsReconsent) return { ok: false, reason: 'needs_reconsent' }

  return {
    ok: true,
    auth: { mode: 'user', supabase, userId: token.userId, companyId },
    source: 'user',
    tokenUserId: token.userId,
  }
}

export interface CompanyTokenUser {
  userId: string
  needsReconsent: boolean
  /**
   * When the serving row was issued (last consent or refresh; storeTokens is
   * DELETE + INSERT). Personal SKV sessions live ~65 minutes from this time,
   * so consumers (the agent briefing) can reason about likely expiry.
   */
  createdAt: string | null
}

/**
 * The token rows whose owner is a member of the row's company now, in the
 * order given.
 *
 * A token row is one person's BankID session for one company, and the
 * connection belongs to the person who made it: it serves the company only
 * while that person is in it. Removing a member deletes the membership and
 * leaves their token row in place, so every pick of whose token serves a
 * company goes through here.
 *
 * company_members is readable for the same companies as the token table (both
 * SELECT policies are user_company_ids()), so a session that sees a company's
 * token rows also sees which of their owners are still members. Throws when
 * the membership could not be read: "could not check" is not "nobody".
 */
export async function keepRowsOfCurrentMembers<Row extends { company_id: string; user_id: string }>(
  supabase: SupabaseClient,
  rows: readonly Row[],
): Promise<Row[]> {
  const members = new Set<string>()
  // (company_id, user_id) is unique, so the order is total and the pages hold.
  for (const companyIds of chunk([...new Set(rows.map((row) => row.company_id))], ID_READ_CHUNK)) {
    const memberships = await fetchAllRows<{ company_id: string; user_id: string }>(({ from, to }) =>
      supabase
        .from('company_members')
        .select('company_id, user_id')
        .in('company_id', companyIds)
        .order('company_id', { ascending: true })
        .order('user_id', { ascending: true })
        .range(from, to),
    )
    for (const membership of memberships) members.add(`${membership.company_id}:${membership.user_id}`)
  }
  return rows.filter((row) => members.has(`${row.company_id}:${row.user_id}`))
}

/**
 * Pick the token row that should serve a read for this company.
 *
 * Only rows of people who are still members of the company count
 * (keepRowsOfCurrentMembers). Among those, a deterministic order:
 *   1. active rows before needs_reconsent rows (a dead row must not shadow a
 *      live one connected by another member)
 *   2. within the same status, the preferred user's own row first
 *   3. then the most recently issued row (storeTokens is DELETE + INSERT, so
 *      created_at is the last consent or refresh)
 *
 * Reads all of the company's rows (one per connected member; a handful at
 * most) instead of `.maybeSingle()`, which errors on the second row and used
 * to turn "two members connected" into "nobody connected" for everyone.
 *
 * Returns null when no member of the company has a token row, and when the
 * rows or the membership could not be read. The token table's SELECT policy
 * is company-scoped, so a user-session client only ever sees rows for
 * companies the caller belongs to.
 */
export async function findCompanyTokenUser(
  supabase: SupabaseClient,
  companyId: string,
  opts: CompanyTokenUserOptions = {}
): Promise<CompanyTokenUser | null> {
  try {
    return await findCompanyTokenUserOrThrow(supabase, companyId, opts)
  } catch (err) {
    log.warn('failed to look up company token rows or their members', {
      companyId,
      error: err instanceof Error ? err.message : String(err),
    })
    return null
  }
}

interface CompanyTokenUserOptions {
  preferUserId?: string
  /** Members whose connection Skatteverket has already refused this read. */
  exceptUserIds?: readonly string[]
}

/**
 * findCompanyTokenUser that throws when the token rows or the membership
 * cannot be read, for a caller that must tell "could not check" from "nobody
 * connected" (the agent's connection health). Null still means no member has
 * a token row.
 */
export async function findCompanyTokenUserOrThrow(
  supabase: SupabaseClient,
  companyId: string,
  opts: CompanyTokenUserOptions = {}
): Promise<CompanyTokenUser | null> {
  const { data, error } = await supabase
    .from('skatteverket_tokens')
    .select('user_id, status, created_at')
    .eq('company_id', companyId)
    .order('created_at', { ascending: false })

  if (error) throw new Error(`skatteverket_tokens read failed: ${error.message}`)

  const stored = (
    (data ?? []) as Array<{ user_id: string | null; status: string | null; created_at: string | null }>
  )
    .flatMap((row) => (typeof row.user_id === 'string' ? [{ ...row, user_id: row.user_id, company_id: companyId }] : []))
    .filter((row) => !opts.exceptUserIds?.includes(row.user_id))
  if (stored.length === 0) return null

  const rows = await keepRowsOfCurrentMembers(supabase, stored)
  if (rows.length === 0) return null

  const active = rows.filter(row => row.status !== 'needs_reconsent')
  const pool = active.length > 0 ? active : rows
  const own = opts.preferUserId ? pool.find(row => row.user_id === opts.preferUserId) : undefined
  const pick = own ?? pool[0]

  return {
    userId: pick.user_id,
    needsReconsent: pick.status === 'needs_reconsent',
    createdAt: pick.created_at ?? null,
  }
}
