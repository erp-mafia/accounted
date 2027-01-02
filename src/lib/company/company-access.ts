import type { SupabaseClient } from '@supabase/supabase-js'
import { effectiveOrgNumber } from '@/lib/company/org-number'

export interface LiveMembership {
  role: string
  /** company_settings.company_name, else companies.name; null when neither holds a name. */
  companyName: string | null
  /**
   * The company's number as stored (effectiveOrgNumber), null when it has
   * none. An enskild firma's is its owner's personnummer: mask it before it
   * leaves the server.
   */
  orgNumber: string | null
}

type EmbeddedRow = Record<string, unknown>

/** An embedded to-one row, in either PostgREST shape. */
function embeddedRow(embedded: unknown): EmbeddedRow {
  const row = Array.isArray(embedded) ? embedded[0] : embedded
  return row && typeof row === 'object' ? (row as EmbeddedRow) : {}
}

const textOrNull = (value: unknown): string | null =>
  typeof value === 'string' && value.trim().length > 0 ? value : null

/** The display name and the number out of the row's embedded companies(...). */
function embeddedCompanyIdentity(embedded: unknown): Pick<LiveMembership, 'companyName' | 'orgNumber'> {
  const company = embeddedRow(embedded)
  const settings = embeddedRow(company.company_settings)
  return {
    companyName: textOrNull(settings.company_name) ?? textOrNull(company.name),
    orgNumber: effectiveOrgNumber(textOrNull(settings.org_number), textOrNull(company.org_number)),
  }
}

/** The membership in the row readLiveMembership reads. */
function liveMembershipOf(row: EmbeddedRow): LiveMembership {
  return { role: row.role as string, ...embeddedCompanyIdentity(row.companies) }
}

/** What the live-membership read said of one company: null when there is no live membership there. */
export interface KnownMembership {
  companyId: string
  membership: LiveMembership | null
}

/**
 * The answer api_key_caller (migration 20270102100837) read together with a
 * key, for the key's person: { company_id, row }, the row in the shape
 * readLiveMembership reads. Undefined when none was asked for.
 */
export function knownMembershipFrom(answer: unknown): KnownMembership | undefined {
  const { company_id: companyId, row } = embeddedRow(answer)
  if (typeof companyId !== 'string' || row === undefined) return undefined
  return { companyId, membership: row === null ? null : liveMembershipOf(embeddedRow(row)) }
}

/**
 * The user's membership in a company that is still live. Null when the user is
 * not a member or the company is archived: the two read alike, so a door tells
 * an outsider nothing about a deleted company. Throws when the read failed:
 * "could not check" is not "no".
 *
 * The one answer for the doors that run as the service role: the v1 company
 * gate, MCP routing, /api/events, the calendar feed and the attest mail's link.
 * RLS does not apply there, so this read is all that keeps an archived company
 * out of reach; a session gets the same rule from user_company_ids().
 *
 * Archived includes the retained source of a migration reset. Nothing here
 * touches it: its write freeze is in the database, and its statutory archive
 * is read by the replacement company's owner through
 * /api/company/[id]/migration-reset/archive, which does not come through here.
 * The other sanctioned reader of an archived company is the 18-month export
 * window of a deleted one (lib/company/deleted-company-export, terms 9.3):
 * read only, owners and admins, session routes only.
 *
 * `known` is the same answer for the same user, read earlier in this request
 * (validateApiKey().membership). It is taken when it is for this company.
 */
export async function readLiveMembership(
  supabase: SupabaseClient,
  userId: string,
  companyId: string,
  known?: KnownMembership | null,
): Promise<LiveMembership | null> {
  if (known && known.companyId.toLowerCase() === companyId.toLowerCase()) return known.membership

  // One query: the membership, the archived flag and both sources of the name
  // and the number (company_settings is one-to-one on company_id).
  const { data, error } = await supabase
    .from('company_members')
    .select('company_id, role, companies!inner(archived_at, name, org_number, company_settings(company_name, org_number))')
    .eq('user_id', userId)
    .eq('company_id', companyId)
    .is('companies.archived_at', null)
    .maybeSingle()

  if (error) throw error
  if (!data) return null
  return liveMembershipOf(data)
}

/** Pairs one live-membership read carries, so its URL stays short. */
const LIVE_PAIRS_PER_READ = 50

/** The key liveMemberships answers a pair under. */
export function membershipKey(companyId: string, userId: string): string {
  return `${companyId.toLowerCase()}:${userId.toLowerCase()}`
}

/**
 * readLiveMembership for many (company, user) pairs at once, for the service
 * role reading on behalf of many people: the pairs (membershipKey) whose user
 * is still a member of a live company. A pair whose user left the company,
 * was removed from it, or whose company is archived is not in the answer.
 * Batched, each read scoped to the pairs' own companies and users. Throws
 * when a read failed: "could not check" is not "no".
 */
export async function liveMemberships(
  supabase: SupabaseClient,
  pairs: ReadonlyArray<{ companyId: string; userId: string }>,
): Promise<Set<string>> {
  const live = new Set<string>()
  const unique = [...new Map(pairs.map((p) => [membershipKey(p.companyId, p.userId), p])).values()]
  for (let i = 0; i < unique.length; i += LIVE_PAIRS_PER_READ) {
    const slice = unique.slice(i, i + LIVE_PAIRS_PER_READ)
    const asked = new Set(slice.map((p) => membershipKey(p.companyId, p.userId)))
    const { data, error } = await supabase
      .from('company_members')
      .select('company_id, user_id, companies!inner(archived_at)')
      .in('company_id', [...new Set(slice.map((p) => p.companyId))])
      .in('user_id', [...new Set(slice.map((p) => p.userId))])
      .is('companies.archived_at', null)
    if (error) throw error
    for (const row of (data ?? []) as Array<{ company_id: string; user_id: string }>) {
      // The read crosses the slice's companies and users: only the pairs asked for count.
      const key = membershipKey(row.company_id, row.user_id)
      if (asked.has(key)) live.add(key)
    }
  }
  return live
}
