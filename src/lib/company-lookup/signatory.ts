import type { SupabaseClient } from '@supabase/supabase-js'
import { orgNumberKey, registrationNumberKey } from '@/lib/invariants/org-number'
import { isCeasedCompanyStatus } from './engagements'

/**
 * Whether a person is a firmatecknare of an organisationsnummer, proven with
 * their own BankID.
 *
 * An org number in Accounted is typed into the company settings, not proven,
 * and any number may be typed. Where a company's number opens something that
 * belongs to the real company (its mail in a digital mailbox), the person
 * asking has to show they may act for it. The proof is the one a BankID login
 * already brings: TIC's CompanyRoles enrichment of Bolagsverket's register,
 * fetched for the BankID personnummer at every BankID login, and when BankID
 * is linked, and stored per user in `bankid_enrichment` (written by the
 * service role only).
 *
 * The roles count only for a proven link (`email_verified_at`, see
 * lib/company-lookup/own-firm.ts) and only when they were read after the
 * BankID identity was linked to the account: roles left from an earlier
 * identity never count for a later one.
 */

/**
 * Bolagsverket's position codes (CompanyRoles `positionTypes`) whose holder
 * represents the company and signs its name:
 *
 *   LE, OF      styrelseledamot, ordförande: the board represents the company
 *               and signs its name (ABL 8 kap. 35 §)
 *   VD, EVD     verkställande direktör, also one outside the board (8 kap. 36 §)
 *   VVD, EVVD   vice verkställande direktör, under the VD rules (8 kap. 28 §)
 *   EFT         särskild firmatecknare outside the board (8 kap. 37 §)
 *   LI          likvidator, in the board's and the VD's place (25 kap. 30 §)
 *   BO, KP      bolagsman of a handelsbolag, komplementär of a kommanditbolag
 *               (HBL 2 kap. 17 §, 3 kap. 1 §)
 *
 * A styrelsesuppleant (SU) signs only when the board has given the deputies
 * that right (särskild firmatecknare, "någon annan" in 8 kap. 37 §), which the
 * register says in its text and not in the position: see deputySignsAlone.
 *
 * Not counted: revisor, kommanditdelägare (not behörig to represent the
 * company, HBL 3 kap. 7 §), delgivningsmottagare, prokurist,
 * likvidatorssuppleant and innehavare (a sole trader's firm has no business
 * mailbox).
 */
const SIGNATORY_POSITION_CODES: ReadonlySet<string> = new Set(['LE', 'OF', 'VD', 'EVD', 'VVD', 'EVVD', 'EFT', 'LI', 'BO', 'KP'])

const DEPUTY_POSITION_CODE = 'SU'

interface StoredRole {
  companyRegistrationNumber?: unknown
  positionTypes?: unknown
  signatureDescription?: unknown
  positionEnd?: unknown
  companyStatus?: unknown
}

/** The signers a "var för sig" clause may list for the deputies in it to count, as Bolagsverket writes them. */
const DEPUTY_SIGNERS: ReadonlySet<string> = new Set(['suppleanten', 'suppleanterna'])
const OTHER_SIGNERS: ReadonlySet<string> = new Set(['ledamoten', 'ledamöterna', 'externa firmatecknaren', 'externa firmatecknarna'])

/**
 * Whether a company's registered firmateckning lets its deputies sign alone.
 * Bolagsverket writes one clause per rule, run together, with ">" before each
 * signer or "/" where a line ended: "Firman tecknas av styrelsen Firman tecknas
 * var för sig av >ledamoten >suppleanten". Only a "var för sig" clause that
 * lists the deputies, and nothing but signers known here, counts. Anything else
 * in it may bind the deputy to another signer (8 kap. 39 §: "ledamöterna eller
 * en av dem i förening med >suppleanten"), so it proves nothing.
 */
function deputySignsAlone(signatureDescription: unknown): boolean {
  if (typeof signatureDescription !== 'string') return false
  return signatureDescription.split(/(?=Firman tecknas|Dessutom har)/).some((clause) => {
    const [rule, ...parts] = clause.split(/[>/]/).map((part) => part.replace(/\s+/g, ' ').trim().replace(/\.$/, ''))
    const signers = parts.filter(Boolean)
    return (
      rule === 'Firman tecknas var för sig av' &&
      signers.some((signer) => DEPUTY_SIGNERS.has(signer)) &&
      signers.every((signer) => DEPUTY_SIGNERS.has(signer) || OTHER_SIGNERS.has(signer))
    )
  })
}

/**
 * Whether stored CompanyRoles list a position that signs for `orgNumber`:
 * still held, in a company that has not ceased. A deputy's signs when the
 * firmateckning read with the role says so (deputySignsAlone). `roles` is read
 * straight from a jsonb column, so anything that is not an array lists nothing.
 */
export function holdsSignatoryPosition(roles: unknown, orgNumber: string): boolean {
  const key = orgNumberKey(orgNumber)
  if (!key || !Array.isArray(roles)) return false
  return (roles as StoredRole[]).some((role) => {
    if (!role || typeof role.companyRegistrationNumber !== 'string') return false
    if (registrationNumberKey(role.companyRegistrationNumber) !== key) return false
    // Loose `!= null` on purpose, as in addableEngagements: TIC has sent undefined for an open position.
    if (role.positionEnd != null) return false
    if (isCeasedCompanyStatus(typeof role.companyStatus === 'string' ? role.companyStatus : null)) return false
    return Array.isArray(role.positionTypes) && role.positionTypes.some((value) => {
      const code = typeof value === 'string' ? value.trim().toUpperCase() : ''
      return SIGNATORY_POSITION_CODES.has(code) || (code === DEPUTY_POSITION_CODE && deputySignsAlone(role.signatureDescription))
    })
  })
}

/**
 * 'proven': one of the people is a firmatecknare of the number.
 * 'not_signatory': none is, though at least one has register roles from a
 * proven BankID login to read.
 * 'no_bankid': none of them has a proven BankID login with roles read since
 * it was linked.
 */
export type SignatoryProof = 'proven' | 'not_signatory' | 'no_bankid'

/**
 * The stored register roles of `userIds` that count as their own BankID's:
 * one list per person with a proven link, read after that link was made (see
 * the top of this file). Empty when none of them has one. A failed read
 * throws: not knowing is not a proof.
 */
async function countedRoleLists(service: SupabaseClient, userIds: readonly string[]): Promise<unknown[]> {
  const ids = [...new Set(userIds.filter(Boolean))]
  if (ids.length === 0) return []
  const [identities, enrichments] = await Promise.all([
    service.from('bankid_identities').select('user_id, email_verified_at, linked_at').in('user_id', ids),
    service.from('bankid_enrichment').select('user_id, company_roles, updated_at').in('user_id', ids),
  ])
  if (identities.error) throw new Error(`bankid identity read failed: ${identities.error.message}`)
  if (enrichments.error) throw new Error(`bankid enrichment read failed: ${enrichments.error.message}`)

  const linkedAt = new Map<string, number>()
  for (const row of (identities.data ?? []) as Array<{ user_id: string; email_verified_at: string | null; linked_at: string | null }>) {
    const at = row.linked_at ? Date.parse(row.linked_at) : Number.NaN
    if (row.email_verified_at && Number.isFinite(at)) linkedAt.set(row.user_id, at)
  }

  const lists: unknown[] = []
  for (const row of (enrichments.data ?? []) as Array<{ user_id: string; company_roles: unknown; updated_at: string | null }>) {
    const linked = linkedAt.get(row.user_id)
    const readAt = row.updated_at ? Date.parse(row.updated_at) : Number.NaN
    if (linked === undefined || !Number.isFinite(readAt) || readAt < linked) continue
    lists.push(row.company_roles)
  }
  return lists
}

/**
 * Whether any of `userIds` is a firmatecknare of `orgNumber` by their own
 * BankID (see the top of this file). Takes the service-role client. A failed
 * read throws: not knowing is not a proof.
 */
export async function bankIdSignatoryProof(
  service: SupabaseClient,
  userIds: readonly string[],
  orgNumber: string,
): Promise<SignatoryProof> {
  const lists = await countedRoleLists(service, userIds)
  if (lists.length === 0) return 'no_bankid'
  return lists.some((roles) => holdsSignatoryPosition(roles, orgNumber)) ? 'proven' : 'not_signatory'
}

/**
 * The org numbers among `orgNumbers` that one of `userIds` is a firmatecknare
 * of by their own BankID: bankIdSignatoryProof's 'proven' for each number,
 * with the roles read once for all of them. Takes the service-role client. A
 * failed read throws.
 */
export async function bankIdSignatoryOrgNumbers(
  service: SupabaseClient,
  userIds: readonly string[],
  orgNumbers: readonly string[],
): Promise<string[]> {
  if (orgNumbers.length === 0) return []
  const lists = await countedRoleLists(service, userIds)
  return orgNumbers.filter((orgNumber) => lists.some((roles) => holdsSignatoryPosition(roles, orgNumber)))
}

/**
 * The roles among `roles` (as TIC sent them) that concern `orgNumber`, so a
 * client connect link keeps only those of the person who identified on it,
 * never the rest of their register entries. Anything that is not an array
 * concerns nothing.
 */
export function rolesConcerning(roles: unknown, orgNumber: string): unknown[] {
  const key = orgNumberKey(orgNumber)
  if (!key || !Array.isArray(roles)) return []
  return (roles as StoredRole[]).filter(
    (role) => !!role && typeof role.companyRegistrationNumber === 'string' && registrationNumberKey(role.companyRegistrationNumber) === key,
  )
}

/** How long an identification on a client connect link proves a firmatecknare for the company (the Kivra activation can land days later). */
export const CLIENT_LINK_PROOF_DAYS = 30

/**
 * Whether someone proved with their own BankID, on a client connect link of
 * `companyId` (public.client_connect_identities), that they sign for
 * `orgNumber`, for the Kivra inbox: the register roles TIC read for that
 * BankID at the identification, kept for the company's org number, hold a
 * signing position (holdsSignatoryPosition), within CLIENT_LINK_PROOF_DAYS,
 * on a link that asked for Kivra, that no newer link ended, and that the
 * company's current byrå team sent. The person has no account, so this is the
 * proof bankIdSignatoryProof gives for a member; it reaches no further than
 * what the person was asked on the link. Takes the service-role client. A
 * failed read throws: not knowing is not a proof.
 */
export async function clientLinkSignatoryProof(
  service: SupabaseClient,
  companyId: string,
  orgNumber: string,
  now: number = Date.now(),
): Promise<boolean> {
  const since = new Date(now - CLIENT_LINK_PROOF_DAYS * 24 * 60 * 60 * 1000).toISOString()
  const [company, identities] = await Promise.all([
    service.from('companies').select('team_id').eq('id', companyId).maybeSingle(),
    service
      .from('client_connect_identities')
      .select('team_id, company_roles, client_connect_links!inner(steps, revoked_at)')
      .eq('company_id', companyId)
      .eq('roles_read', true)
      .eq('signatory', true)
      .gte('identified_at', since)
      .order('identified_at', { ascending: false })
      .limit(50),
  ])
  if (company.error) throw new Error(`company read failed: ${company.error.message}`)
  if (identities.error) throw new Error(`client link identity read failed: ${identities.error.message}`)
  const teamId = (company.data as { team_id?: string | null } | null)?.team_id ?? null
  if (!teamId) return false
  type Link = { steps?: unknown; revoked_at?: unknown }
  type Row = { team_id: string; company_roles: unknown; client_connect_links: Link | Link[] | null }
  return ((identities.data ?? []) as Row[]).some((row) => {
    const link = Array.isArray(row.client_connect_links) ? row.client_connect_links[0] : row.client_connect_links
    const askedKivra = Array.isArray(link?.steps) && link.steps.includes('kivra')
    return row.team_id === teamId && askedKivra && link?.revoked_at == null && holdsSignatoryPosition(row.company_roles, orgNumber)
  })
}
