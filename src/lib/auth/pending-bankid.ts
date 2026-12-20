/**
 * The pending BankID link of a signup, and the one click that promotes it.
 *
 * A BankID signup (extensions/general/tic, POST /bankid/complete) creates the
 * auth user with the typed address unconfirmed, a bankid_identities row with
 * email_verified_at NULL, and app_metadata.bankid_pending. The link counts
 * once the address is proven for that signup, and the proof is the click on
 * the mail the signup itself sent. That mail's link carries a signature over
 * the signup's user id and the mail's one-time token (bankIdSignupProof);
 * every other sign-in to the account drops the pending link instead.
 *
 * Core, because /auth/callback and /api/auth/otp verify the links and core
 * cannot import from extensions; the tic extension imports it from here.
 */
import { createHmac, timingSafeEqual } from 'node:crypto'
import type { SupabaseClient, User } from '@supabase/supabase-js'
import { sha256Key } from '@/lib/crypto/aes-gcm'
import { createLogger } from '@/lib/logger'

const log = createLogger('auth/pending-bankid')

/** Query parameter of the signup's own mail link that carries the proof. */
export const BANKID_SIGNUP_PROOF_PARAM = 'proof'

/** The subset of the auth user the adoption checks read. */
export type AdoptionUser = Pick<User, 'identities' | 'app_metadata' | 'email_confirmed_at'>

/**
 * True when the account has a credential the BankID signup never created:
 * a non-email identity (Google) or a password the user set themselves
 * (`has_password: true`, written only by POST /api/account/password).
 */
export function hasForeignCredential(user: AdoptionUser): boolean {
  if ((user.identities ?? []).some((identity) => identity.provider !== 'email')) return true
  return user.app_metadata?.has_password === true
}

/**
 * True when the pending account is still exactly what the BankID signup made:
 * address unconfirmed, no foreign credential. Only such an account is mailed a
 * new confirmation link, or deleted outright when the same BankID signs up
 * again (typo'd address, lost mail): nobody else has a stake in it yet.
 */
export function isUnadoptedPendingAccount(user: AdoptionUser): boolean {
  return !user.email_confirmed_at && !hasForeignCredential(user)
}

function proofMac(userId: string, tokenHash: string): Buffer {
  const secret = process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!secret) throw new Error('SUPABASE_SERVICE_ROLE_KEY is required for the BankID signup mail')
  return createHmac('sha256', sha256Key('bankid-signup-mail:v1:' + secret))
    .update(`${userId}|${tokenHash}`)
    .digest()
}

/** What the signup's own mail link carries beside its one-time token. */
export function bankIdSignupProof(userId: string, tokenHash: string): string {
  return proofMac(userId, tokenHash).toString('base64url')
}

/** The emailed link a person clicked, as /auth/callback verified it. */
export interface VerifiedEmailLink {
  tokenHash: string
  type: string
  proof: string | null
}

function isOwnSignupMail(link: VerifiedEmailLink | null, userId: string): boolean {
  if (!link?.proof || link.type !== 'magiclink') return false
  const given = Buffer.from(link.proof, 'base64url')
  const expected = proofMac(userId, link.tokenHash)
  return given.length === expected.length && timingSafeEqual(given, expected)
}

/**
 * Remove the pending BankID link: delete the unverified identity row and drop
 * `bankid_pending` from app_metadata. `bankid_linked` is untouched (a pending
 * signup never set it). Returns false when the row delete failed, with the
 * flag left in place so a later emailed link, code or BankID attempt tries
 * again; the flag update is best-effort.
 */
export async function revokePendingIdentity(
  service: SupabaseClient,
  userId: string,
  priorAppMetadata: Record<string, unknown> | undefined,
): Promise<boolean> {
  const { error: deleteError } = await service
    .from('bankid_identities')
    .delete()
    .eq('user_id', userId)
    .is('email_verified_at', null)
  if (deleteError) {
    log.error('could not delete the pending bankid identity', {
      userId,
      code: deleteError.code,
      message: deleteError.message,
    })
    return false
  }

  const { error: metaError } = await service.auth.admin.updateUserById(userId, {
    // null removes the key under GoTrue's merge semantics and is falsy if the
    // metadata is ever replaced wholesale instead.
    app_metadata: { ...(priorAppMetadata ?? {}), bankid_pending: null },
  })
  if (metaError) {
    log.error('could not clear bankid_pending', { userId, code: metaError.code, message: metaError.message })
  }
  return true
}

/**
 * Settle the pending BankID link of an account somebody just signed in to.
 * Promotes it (email_verified_at, and bankid_linked, the MFA exemption in
 * lib/auth/mfa.ts) when `link` is the signup's own mail and the account has
 * no credential of another kind; drops it on every other sign-in. Pass null
 * for a sign-in that is no emailed link. Somebody who lost the link this way
 * signs in by another method and links BankID under Settings. The auth server
 * voids the own mail's token once the address is confirmed in another way.
 *
 * Gated on the bankid_pending flag, so ordinary sign-ins cost nothing extra.
 * Failures are logged and never block the sign-in: the link then stays
 * pending, which signs nobody in.
 */
export async function settlePendingBankIdLink(
  service: () => SupabaseClient,
  user: { id: string; app_metadata?: Record<string, unknown> },
  link: VerifiedEmailLink | null,
): Promise<void> {
  if (user.app_metadata?.bankid_pending !== true) return

  try {
    const supabase = service()

    // Fresh, authoritative copy: identities and app_metadata as of now.
    const { data, error: userError } = await supabase.auth.admin.getUserById(user.id)
    const current = data?.user
    if (userError || !current) {
      log.error('pending bankid user lookup failed', { userId: user.id, message: userError?.message })
      return
    }

    if (!isOwnSignupMail(link, user.id) || hasForeignCredential(current)) {
      log.warn('pending bankid identity dropped: signed in another way', { userId: user.id, type: link?.type })
      await revokePendingIdentity(supabase, user.id, current.app_metadata)
      return
    }

    const { data: promoted, error: promoteError } = await supabase
      .from('bankid_identities')
      .update({ email_verified_at: new Date().toISOString() })
      .eq('user_id', user.id)
      .is('email_verified_at', null)
      .select('id')
    if (promoteError) {
      log.error('pending bankid promotion failed', { userId: user.id, message: promoteError.message })
      return
    }
    // No row left to promote: only the stale flag goes.
    const { error: metaError } = await supabase.auth.admin.updateUserById(user.id, {
      app_metadata: {
        ...(current.app_metadata ?? {}),
        ...(promoted?.length ? { bankid_linked: true } : {}),
        bankid_pending: null,
      },
    })
    if (metaError) {
      log.error('could not record the promoted bankid link', { userId: user.id, message: metaError.message })
    }
  } catch (err) {
    log.error('settling the pending bankid link failed', { userId: user.id, err })
  }
}
