/**
 * One-time link codes + phone-link lifecycle.
 *
 * The code proves control of an Accounted account (minted in an authenticated
 * settings panel) and sending it proves possession of the phone; the webhook
 * binds the two. Invite-token pattern (lib/auth/invite-tokens.ts): the raw
 * code exists only in the user's chat, the DB stores a hash. That hash is
 * HMAC-peppered, NOT a plain sha256: invite tokens are 256-bit random, but a
 * link code is one of 30^6 values behind a fixed 'AC-' prefix, and enumerating
 * that space offline takes about a second (the exact reason phone-crypto.ts
 * peppers the phone hash).
 *
 * All functions here take a SERVICE-ROLE client: whatsapp_link_codes has RLS
 * enabled with no policies, and link INSERTs are service-role only by design
 * (see migration 20260802090000).
 */

import crypto from 'crypto'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { WhatsAppPhoneLink } from '@/types'
import { createLogger } from '@/lib/logger'
import { keepsTheBooks } from './keeps-the-books'
import { encryptPhone, hashPhone, hashSecret, maskPhone } from './phone-crypto'

const log = createLogger('whatsapp-inbox/linking')

/** Uppercased twin of generate_inbox_local_part's ambiguity-free alphabet
 *  (no I/L/O/U, no 0/1): codes survive being read aloud or retyped. */
export const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTVWXYZ23456789'
export const CODE_PREFIX = 'AC-'
export const CODE_LENGTH = 6
export const CODE_TTL_MS = 10 * 60 * 1000
/** Codes a single account may mint inside the TTL window before it must wait.
 *  The panel mints one per visit; anything above this is a script. */
export const MAX_CODES_PER_TTL_WINDOW = 5

export function hashLinkCode(code: string): string {
  return hashSecret(code)
}

/** Thrown by mintLinkCode when the caller is minting far too fast. */
export class LinkCodeRateLimitError extends Error {
  readonly name = 'LinkCodeRateLimitError'
  constructor() {
    super('Too many link codes requested')
  }
}

/**
 * Normalize a chat message into a canonical code ('AC-7KP4QF') or null when
 * the text does not look like a code at all. Forgiving on formatting (trims,
 * uppercases, tolerates a missing hyphen), but a BARE 6-char body without the
 * AC prefix must contain at least one digit: otherwise ordinary greetings
 * built from alphabet letters ('hej hej' -> HEJHEJ) would read as codes and
 * earn a confusing M2 instead of the M1 greeting. The panel and the wa.me
 * prefill always carry the prefix, so prefixed codes are never rejected.
 */
export function normalizeLinkCode(text: string | null | undefined): string | null {
  if (!text) return null
  const compact = text.trim().toUpperCase().replace(/\s+/g, '')
  // A company code (mintCompanyLinkCode) is longer and only read with its
  // prefix: it lives for days, so it needs the larger space. No text the
  // six-character form below accepts has this length.
  const companyMatch = compact.match(/^AC-?([A-Z2-9]{10})$/)
  if (companyMatch) {
    for (const ch of companyMatch[1]) {
      if (!CODE_ALPHABET.includes(ch)) return null
    }
    return `${CODE_PREFIX}${companyMatch[1]}`
  }
  const match = compact.match(/^(AC-?)?([A-Z2-9]{6})$/)
  if (!match) return null
  const hasPrefix = match[1] != null
  const body = match[2]
  for (const ch of body) {
    if (!CODE_ALPHABET.includes(ch)) return null
  }
  if (!hasPrefix && !/[2-9]/.test(body)) return null
  return `${CODE_PREFIX}${body}`
}

export function looksLikeLinkCode(text: string | null | undefined): boolean {
  return normalizeLinkCode(text) !== null
}

export interface MintedCode {
  code: string
  expiresAt: string
}

/**
 * Mint a fresh code for the settings panel.
 *
 * Exactly one code per account is live at a time: minting burns the caller's
 * earlier unused codes, so the panel showing a code is the only code that
 * works. Minting is also capped per TTL window, because the route is an
 * authenticated unbounded INSERT otherwise.
 */
export async function mintLinkCode(
  serviceClient: SupabaseClient,
  userId: string,
): Promise<MintedCode> {
  // The person's own codes only: a code minted for a company (below) is
  // neither counted nor burnt here.
  const windowStart = new Date(Date.now() - CODE_TTL_MS).toISOString()
  const { count, error: countError } = await serviceClient
    .from('whatsapp_link_codes')
    .select('id', { count: 'exact', head: true })
    .eq('user_id', userId)
    .is('company_id', null)
    .gte('created_at', windowStart)
  if (countError) throw new Error(`Failed to count link codes: ${countError.message}`)
  if ((count ?? 0) >= MAX_CODES_PER_TTL_WINDOW) throw new LinkCodeRateLimitError()

  await serviceClient
    .from('whatsapp_link_codes')
    .update({ used_at: new Date().toISOString() })
    .eq('user_id', userId)
    .is('company_id', null)
    .is('used_at', null)

  const code = randomLinkCode()
  const expiresAt = new Date(Date.now() + CODE_TTL_MS).toISOString()

  const { error } = await serviceClient.from('whatsapp_link_codes').insert({
    user_id: userId,
    code_hash: hashLinkCode(code),
    expires_at: expiresAt,
  })
  if (error) throw new Error(`Failed to mint link code: ${error.message}`)

  return { code, expiresAt }
}

function randomLinkCode(length: number = CODE_LENGTH): string {
  let body = ''
  for (let i = 0; i < length; i++) {
    body += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)]
  }
  return `${CODE_PREFIX}${body}`
}

/** A company code travels as a link to someone with no login, who may open it days later. */
export const COMPANY_CODE_TTL_MS = 7 * 24 * 60 * 60 * 1000
/** Live for days and many at once, so longer than a person's 10-minute code: 30^10 values, not 30^6. */
export const COMPANY_CODE_LENGTH = 10
/** Company codes one member may mint in an hour: one per customer is the use, anything above is a script. */
export const MAX_COMPANY_CODES_PER_HOUR = 20

/**
 * Mint a code that binds the number sending it to the COMPANY, not to a
 * person: for a sender with no login, such as a byrå's customer. Several may
 * be live at once (one per customer), so nothing is burnt; the number of
 * codes is capped per member and hour instead.
 */
export async function mintCompanyLinkCode(
  serviceClient: SupabaseClient,
  args: { userId: string; companyId: string },
): Promise<MintedCode> {
  const windowStart = new Date(Date.now() - 60 * 60 * 1000).toISOString()
  const { count, error: countError } = await serviceClient
    .from('whatsapp_link_codes')
    .select('id', { count: 'exact', head: true })
    .eq('user_id', args.userId)
    .not('company_id', 'is', null)
    .gte('created_at', windowStart)
  if (countError) throw new Error(`Failed to count company link codes: ${countError.message}`)
  if ((count ?? 0) >= MAX_COMPANY_CODES_PER_HOUR) throw new LinkCodeRateLimitError()

  const code = randomLinkCode(COMPANY_CODE_LENGTH)
  const expiresAt = new Date(Date.now() + COMPANY_CODE_TTL_MS).toISOString()
  const { error } = await serviceClient.from('whatsapp_link_codes').insert({
    user_id: args.userId,
    company_id: args.companyId,
    code_hash: hashLinkCode(code),
    expires_at: expiresAt,
  })
  if (error) throw new Error(`Failed to mint company link code: ${error.message}`)

  return { code, expiresAt }
}

/**
 * Outcome of consuming a code:
 *  - { userId, companyId }: verified and claimed, single-use. companyId is
 *    set when the code was minted for a company (userId is then the member
 *    who minted it), null for a person's own code.
 *  - null: unknown, expired, already used, or lost the claim race. A verdict
 *    about the CODE, so the caller may say "bad code" (M2).
 *  - 'transient_error': the lookup or the claim could not be executed (DB
 *    error, statement timeout). No verdict at all: the code is untouched and
 *    still valid, so the caller must not answer M2 (#2062). Same tri-state
 *    idiom as resolveCompanyTarget in process-inbound.ts.
 */
export type LinkCodeConsumption = { userId: string; companyId: string | null } | null | 'transient_error'

/**
 * Verify + consume a code from an inbound chat message. Single-use is
 * enforced by the guarded UPDATE (used_at IS NULL): a concurrent redelivery
 * loses the race and gets null.
 */
export async function consumeLinkCode(
  serviceClient: SupabaseClient,
  rawText: string,
): Promise<LinkCodeConsumption> {
  const code = normalizeLinkCode(rawText)
  if (!code) return null

  const { data: row, error: lookupError } = await serviceClient
    .from('whatsapp_link_codes')
    .select('id, user_id, company_id, expires_at, used_at')
    .eq('code_hash', hashLinkCode(code))
    .maybeSingle()
  if (lookupError) return 'transient_error'

  if (!row || row.used_at) return null
  if (new Date(row.expires_at).getTime() < Date.now()) return null
  const codeId = row.id as string
  const minterId = row.user_id as string
  const codeCompanyId = (row.company_id as string | null | undefined) ?? null

  // A company code binds a number only while the member who minted it still
  // keeps the books of the live company: a code handed out by someone since
  // removed does not work. Once bound, the link outlives that membership.
  if (codeCompanyId) {
    const keeps = await keepsTheBooks(serviceClient, minterId, codeCompanyId)
    if (keeps === null) return 'transient_error'
    if (!keeps) return null
  }

  const { data: claimed, error: claimError } = await serviceClient
    .from('whatsapp_link_codes')
    .update({ used_at: new Date().toISOString() })
    .eq('id', codeId)
    .is('used_at', null)
    .select('id')
    .maybeSingle()
  if (claimError) return 'transient_error'

  if (!claimed) return null
  return { userId: minterId, companyId: codeCompanyId }
}

export interface CreatedPhoneLink {
  link: WhatsAppPhoneLink
  conversationId: string | null
}

/**
 * Bind a verified phone to a user: revoke whatever active links stand in the
 * way of the two partial-unique indexes (same phone bound elsewhere, or the
 * user re-linking from a new phone), then insert the link + its conversation
 * row. Revocation-not-deletion keeps the trail auditable.
 *
 * With companyId (a code minted for a company) the number is bound to that
 * company instead: user_id stays null and created_by names the member who
 * minted the code. Only a link of the same phone is revoked then; the
 * member's own link and the company's other numbers stay.
 */
export async function createPhoneLink(
  serviceClient: SupabaseClient,
  args: { userId: string; phone: string; profileName?: string | null; companyId?: string | null },
): Promise<CreatedPhoneLink> {
  const phoneHash = hashPhone(args.phone)
  const now = new Date().toISOString()

  await serviceClient
    .from('whatsapp_phone_links')
    .update({ revoked_at: now })
    .eq('phone_hash', phoneHash)
    .is('revoked_at', null)
  if (!args.companyId) {
    await serviceClient
      .from('whatsapp_phone_links')
      .update({ revoked_at: now })
      .eq('user_id', args.userId)
      .is('revoked_at', null)
  }

  const { data: link, error } = args.companyId
    ? await serviceClient
        .from('whatsapp_phone_links')
        .insert({
          user_id: null,
          company_id: args.companyId,
          created_by: args.userId,
          phone_hash: phoneHash,
          phone_enc: encryptPhone(args.phone),
          phone_masked: maskPhone(args.phone),
          wa_profile_name: args.profileName?.slice(0, 200) ?? null,
          last_message_at: now,
        })
        .select('*')
        .single()
    : await serviceClient
        .from('whatsapp_phone_links')
        .insert({
          user_id: args.userId,
          phone_hash: phoneHash,
          phone_enc: encryptPhone(args.phone),
          phone_masked: maskPhone(args.phone),
          wa_profile_name: args.profileName?.slice(0, 200) ?? null,
          last_message_at: now,
        })
        .select('*')
        .single()
  if (error || !link) {
    throw new Error(`Failed to create phone link: ${error?.message ?? 'no row returned'}`)
  }

  const { data: conversation } = await serviceClient
    .from('whatsapp_conversations')
    .insert({
      phone_link_id: link.id,
      last_inbound_at: now,
      service_window_expires_at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
    })
    .select('id')
    .maybeSingle()

  return { link: link as WhatsAppPhoneLink, conversationId: conversation?.id ?? null }
}

/**
 * Outcome of looking up a phone:
 *  - WhatsAppPhoneLink: an active link exists, the sender is known.
 *  - null: no active link. A verdict about the PHONE, so the caller may run
 *    the unknown-sender path (M1 greeting, M2 bad code).
 *  - 'transient_error': the read could not be executed (DB error, statement
 *    timeout). No verdict at all: collapsing it into null greets an
 *    already-linked user with the onboarding text and invites a second link
 *    flow (#2365), so the caller must claim nothing and ask for a resend.
 *    Same tri-state idiom as LinkCodeConsumption above.
 */
export type PhoneLinkLookup = WhatsAppPhoneLink | null | 'transient_error'

/** Active (non-revoked) link for a phone hash, null when there is none, or
 *  'transient_error' when the lookup itself failed. */
export async function lookupActiveLink(
  serviceClient: SupabaseClient,
  phoneHash: string,
): Promise<PhoneLinkLookup> {
  const { data, error } = await serviceClient
    .from('whatsapp_phone_links')
    .select('*')
    .eq('phone_hash', phoneHash)
    .is('revoked_at', null)
    .maybeSingle()
  if (error) {
    // The error itself is the only signal that separates a one-off timeout
    // from a standing condition: two active rows for one phone hash fail this
    // read the same way on every message, forever. Nothing identifying is
    // logged, the phone hash is peppered and never appears here.
    log.warn('phone link lookup failed; reporting transient', {
      code: error.code,
      error: error.message,
    })
    return 'transient_error'
  }
  return (data as WhatsAppPhoneLink | null) ?? null
}
