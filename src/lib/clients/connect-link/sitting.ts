/**
 * The sitting on a client connect link: the person identifies once with
 * BankID, and what they may do after that (the PEP answer, the bank,
 * Skatteverket, Kivra) is bound to the browser that identified.
 *
 *   1. start: a BankID identification (lib/auth/bankid-identification.ts).
 *      Its session id is a bearer credential for the person's identity, so it
 *      travels only in an HttpOnly cookie, sealed and bound to the link.
 *   2. poll: until BankID answers. On completion the identity row is written
 *      (name, the register roles for the company's org number and whether
 *      one signs for it) with the hash of a
 *      new sitting secret, whose clear value goes into a second HttpOnly
 *      cookie. The personnummer is never stored, nor a hash of it.
 *   3. every later call reads the sitting from that cookie: the identity of
 *      this link whose session hash matches and has not expired.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import type { BankIdIdentified } from '@/lib/auth/bankid-identification'
import { credentialUnread } from '@/lib/auth/credential-unread'
import { holdsSignatoryPosition, rolesConcerning } from '@/lib/company-lookup/signatory'
import { openAesGcm, sealAesGcm, sha256Key } from '@/lib/crypto/aes-gcm'
import { loadCompanyIdentity } from '@/lib/digital-mailboxes/connect'
import type { ClientLinkRow } from './links'
import { generateSittingSecret, isClientLinkSecretFormat, sha256Hex, sittingExpiresAt } from './tokens'

export interface ClientLinkIdentity {
  id: string
  link_id: string
  company_id: string
  given_name: string
  surname: string
  roles_read: boolean
  signatory: boolean
  pep: boolean | null
  pep_note: string | null
  answered_at: string | null
  identified_at: string
}

const IDENTITY_COLUMNS = 'id, link_id, company_id, given_name, surname, roles_read, signatory, pep, pep_note, answered_at, identified_at'

// ---------------------------------------------------------------------------
// The sealed BankID session cookie
// ---------------------------------------------------------------------------

function bankIdCookieKey(): Buffer {
  const secret =
    process.env.BANKID_ENCRYPTION_KEY?.trim() || process.env.SESSION_TIMEOUT_SECRET?.trim() || process.env.SUPABASE_SERVICE_ROLE_KEY?.trim()
  if (!secret) throw new Error('The client link BankID cookie needs BANKID_ENCRYPTION_KEY, SESSION_TIMEOUT_SECRET or SUPABASE_SERVICE_ROLE_KEY')
  return sha256Key(`client-connect-link-bankid-v1:${secret}`)
}

/** Seal a BankID session id for the cookie, bound to the link (AAD) and to an expiry. */
export function sealBankIdSession(sessionId: string, linkId: string, expiresAt: number): string {
  return sealAesGcm(bankIdCookieKey(), JSON.stringify({ s: sessionId, e: expiresAt }), linkId).toString('base64url')
}

/** The BankID session id a cookie carries for this link, or null when it is missing, tampered with, for another link or expired. */
export function openBankIdSession(value: string | undefined | null, linkId: string, now: number = Date.now()): string | null {
  if (!value) return null
  try {
    const opened = JSON.parse(openAesGcm(bankIdCookieKey(), Buffer.from(value, 'base64url'), linkId)) as { s?: unknown; e?: unknown }
    if (typeof opened.s !== 'string' || typeof opened.e !== 'number' || opened.e <= now) return null
    return opened.s
  } catch {
    // A cookie that does not open (tampered with, sealed for another link or
    // under an earlier key) is no BankID session: the poll answers gone and
    // the person starts BankID again.
    return null
  }
}

// ---------------------------------------------------------------------------
// The identity and the sitting
// ---------------------------------------------------------------------------

export interface RecordedIdentity {
  identity: ClientLinkIdentity
  /** The clear sitting secret, for the HttpOnly cookie only. */
  sittingSecret: string
  sittingExpiresAt: string
}

/**
 * Record a completed identification on the link: the roles kept are only
 * those that concern the company's org number, and whether one signs for it.
 * Roles TIC could not read leave the person identified but not a proven
 * firmatecknare.
 */
export async function recordIdentity(
  service: SupabaseClient,
  link: Pick<ClientLinkRow, 'id' | 'company_id' | 'team_id'>,
  identified: BankIdIdentified,
  now: number = Date.now(),
): Promise<RecordedIdentity> {
  const company = await loadCompanyIdentity(service, link.company_id)
  const orgNumber = company?.orgNumber ?? null
  const rolesRead = identified.companyRoles !== null
  const concerning = rolesRead && orgNumber ? rolesConcerning(identified.companyRoles, orgNumber) : []
  const signatory = rolesRead && !!orgNumber && holdsSignatoryPosition(concerning, orgNumber)
  const { secret, hash } = generateSittingSecret()
  const expiresAt = sittingExpiresAt(now)

  const { data, error } = await service
    .from('client_connect_identities')
    .insert({
      link_id: link.id,
      team_id: link.team_id,
      company_id: link.company_id,
      given_name: identified.givenName.trim() || '-',
      surname: identified.surname.trim() || '-',
      roles_read: rolesRead,
      company_roles: concerning,
      signatory,
      session_hash: hash,
      session_expires_at: expiresAt,
      identified_at: new Date(now).toISOString(),
    })
    .select(IDENTITY_COLUMNS)
    .single()
  if (error || !data) throw error ?? new Error('client link identity insert returned no row')
  return { identity: data as ClientLinkIdentity, sittingSecret: secret, sittingExpiresAt: expiresAt }
}

/** The identity of this link that the sitting cookie names, while the sitting lasts; null otherwise. */
export async function readSitting(
  service: SupabaseClient,
  link: Pick<ClientLinkRow, 'id'>,
  cookieValue: string | undefined | null,
  now: number = Date.now(),
): Promise<ClientLinkIdentity | null> {
  if (!isClientLinkSecretFormat(cookieValue)) return null
  const { data, error } = await service
    .from('client_connect_identities')
    .select(IDENTITY_COLUMNS)
    .eq('link_id', link.id)
    .eq('session_hash', sha256Hex(cookieValue))
    .gt('session_expires_at', new Date(now).toISOString())
    .maybeSingle()
  if (error) throw credentialUnread('The sitting of a client connect link', error)
  return (data as ClientLinkIdentity | null) ?? null
}

/** Whether someone on this link has answered the PEP question. */
export async function linkAnswered(service: SupabaseClient, linkId: string): Promise<boolean> {
  const { count, error } = await service
    .from('client_connect_identities')
    .select('id', { count: 'exact', head: true })
    .eq('link_id', linkId)
    .not('answered_at', 'is', null)
  if (error) throw error
  return (count ?? 0) > 0
}

/** The person a link's outcome is told in the name of: the one who answered the question, else the newest who identified. */
export async function linkPerson(service: SupabaseClient, linkId: string): Promise<ClientLinkIdentity | null> {
  const { data, error } = await service
    .from('client_connect_identities')
    .select(IDENTITY_COLUMNS)
    .eq('link_id', linkId)
    .order('identified_at', { ascending: false })
    .limit(20)
  if (error) throw error
  const rows = (data ?? []) as ClientLinkIdentity[]
  return rows.find((row) => row.answered_at !== null) ?? rows[0] ?? null
}

/**
 * Store the person's own PEP answer: no, or yes with which post. Once given it
 * stands (the guard keeps it): a second send answers the identity as it is.
 */
export async function answerPep(
  service: SupabaseClient,
  identityId: string,
  answer: { pep: boolean; note: string | null },
): Promise<ClientLinkIdentity> {
  const { data, error } = await service
    .from('client_connect_identities')
    .update({ pep: answer.pep, pep_note: answer.pep ? answer.note : null, answered_at: new Date().toISOString() })
    .eq('id', identityId)
    .is('answered_at', null)
    .select(IDENTITY_COLUMNS)
    .maybeSingle()
  if (error) throw error
  if (data) return data as ClientLinkIdentity
  const { data: current, error: readError } = await service.from('client_connect_identities').select(IDENTITY_COLUMNS).eq('id', identityId).single()
  if (readError || !current) throw readError ?? new Error('client link identity not found')
  return current as ClientLinkIdentity
}
