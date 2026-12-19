import crypto from 'crypto'
import { openAesGcm, sealAesGcm, sha256Key } from '@/lib/crypto/aes-gcm'

/**
 * Stateless OAuth auth codes.
 * The auth code is an AES-256-GCM encrypted JSON payload containing
 * the user ID, PKCE code_challenge, and expiry.
 *
 * The API key is NOT embedded: it gets created at token exchange
 * after PKCE verification, preventing orphaned keys.
 */

const CODE_TTL_MS = 5 * 60 * 1000 // 5 minutes

function getEncryptionKey(): Buffer {
  const secret = process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!secret) throw new Error('SUPABASE_SERVICE_ROLE_KEY is required')
  return sha256Key(secret)
}

export interface AuthCodePayload {
  userId: string
  codeChallenge: string
  redirectUri: string
  /**
   * Scopes the user consented to grant the resulting API key. Undefined on
   * codes minted before this field was added: the token endpoint falls back
   * to ALL_SCOPES so existing Claude flows are unaffected.
   */
  scopes?: string[]
  /**
   * Company shown on the consent page and used to cap `scopes` to the user's
   * role there. The token route binds the key to it and re-checks the role
   * cap against it. Null for an account with no company yet (issue #1814);
   * undefined on codes minted before the field existed, where the token
   * route falls back to resolving the active company itself.
   */
  companyId?: string | null
  /**
   * Per-key company allowlist chosen on the consent page. A non-empty array
   * restricts the minted key to exactly those companies (api_key_companies
   * rows); null or undefined leaves it unrestricted, reaching every company
   * the user belongs to, including future memberships. When present,
   * `companyId` is always one of these.
   */
  companyIds?: string[] | null
  /**
   * Companies chosen as read-only on the consent page: the key may only read
   * there (api_key_companies.access = 'read'). Always a non-empty subset of
   * `companyIds` when present; null or undefined means none.
   */
  readOnlyCompanyIds?: string[] | null
  /**
   * client_id (the oauth_partner_clients slug) of the partner client the code
   * was issued to, set by /authorize whenever the redirect URI resolved to a
   * partner. /token records the key under that client and, when the client
   * holds a secret, exchanges the code only for a request that authenticates
   * as it. Absent for every other client.
   */
  partnerClientId?: string
  exp: number
}

export function createAuthCode(payload: Omit<AuthCodePayload, 'exp'>): string {
  const data: AuthCodePayload = {
    ...payload,
    exp: Date.now() + CODE_TTL_MS,
  }

  return sealAesGcm(getEncryptionKey(), JSON.stringify(data)).toString('base64url')
}

export function decryptAuthCode(code: string): AuthCodePayload | null {
  try {
    const payload: AuthCodePayload = JSON.parse(openAesGcm(getEncryptionKey(), Buffer.from(code, 'base64url')))

    if (Date.now() > payload.exp) return null

    return payload
  } catch {
    // Fails closed: a code that does not open (tampered, another key, not
    // ours) is no code, and /token refuses it as invalid_grant.
    return null
  }
}

/**
 * Verify PKCE: SHA256(code_verifier) must equal the stored code_challenge.
 * Only S256 is supported (plain is insecure and not advertised).
 */
export function verifyPkce(
  codeVerifier: string,
  codeChallenge: string
): boolean {
  const hash = crypto
    .createHash('sha256')
    .update(codeVerifier)
    .digest('base64url')
  return hash === codeChallenge
}

/**
 * Hash an auth code for replay tracking.
 */
export function hashAuthCode(code: string): string {
  return crypto.createHash('sha256').update(code).digest('hex')
}
