import crypto from 'crypto'
import tls from 'node:tls'

/**
 * Configuration for the system (organization certificate) auth flow.
 *
 * Unlike the personal BankID flow, the system flow authenticates Accounted
 * itself with an organisationscertifikat via the OAuth2 Client Credentials
 * Grant: one token for the whole tenant, no per-user session, no 65-minute
 * refresh treadmill. Companies authorize it once by granting Accounted's org
 * number the behörigheter in OMBUD_ROLES (lib/ombud-client.ts: "Skattekonto,
 * bara läsbehörighet", "Momsdeklaration, ombud") in Skatteverket's Ombud och
 * behörigheter e-service.
 *
 * Skatteverket's org flow is "CCG sysorg": mTLS at the token endpoint (the
 * mtls transport), proven against the test service on 2026-11-03.
 * Everything here is behind SKATTEVERKET_SYSTEM_AUTH_MODE (default 'off')
 * and the transport seam in transport.ts.
 *
 * Modes:
 *   off    : system auth never used (default; behavior identical to before)
 *   shadow : crons log whether a verified grant exists but keep using user
 *            tokens (rollout confidence signal, zero behavior change)
 *   on     : background reads prefer system credentials for companies with a
 *            verified grant; user tokens remain the fallback
 */

export type SystemAuthMode = 'off' | 'shadow' | 'on'
export type SystemAuthMechanism = 'mtls' | 'private_key_jwt' | 'stub'

export function getSystemAuthMode(): SystemAuthMode {
  const raw = (process.env.SKATTEVERKET_SYSTEM_AUTH_MODE ?? 'off').toLowerCase()
  return raw === 'on' || raw === 'shadow' ? raw : 'off'
}

export function getSystemAuthMechanism(): SystemAuthMechanism {
  const raw = (process.env.SKATTEVERKET_SYSTEM_AUTH_MECHANISM ?? '').toLowerCase()
  if (raw === 'mtls' || raw === 'private_key_jwt' || raw === 'stub') return raw
  return 'mtls'
}

export function getSystemTokenUrl(): string | null {
  return process.env.SKATTEVERKET_SYSTEM_OAUTH_TOKEN_URL ?? null
}

export function getSystemClientId(): string | null {
  return process.env.SKATTEVERKET_SYSTEM_CLIENT_ID ?? null
}

/**
 * OAuth2 client secret for the system token request, sent only when set.
 * Skatteverket registers a CCG sysorg application one of two ways:
 * "valfritt certifikat" authenticates the client with client_id +
 * client_secret and takes any org certificate on the TLS handshake (the
 * test application, arcimtechnologyab_gnubok_1); "utpekat certifikat"
 * sends client_id and the named certificate, no secret.
 */
export function getSystemClientSecret(): string | null {
  return process.env.SKATTEVERKET_SYSTEM_CLIENT_SECRET || null
}

/**
 * Default scopes for the system token: exactly the APIs the ombud path calls,
 * under SKV's real scope names (the same ones the BankID flow requests, see
 * src/lib/connect/upstreams/skatteverket-oauth.ts).
 *   ska             Skattekonto (lasombud reads and the grant probe)
 *   momsdeklaration Momsdeklaration (moms_ombud reads)
 *   obr             Ombudshantering (confirmed by Skatteverket 2026-09-01)
 * No AGI scope: AGI kvittens reads always run on a member's own token. Add a
 * scope here only together with the system-mode read that needs it. Override
 * via env.
 */
export function getSystemScopes(): string[] {
  const raw = process.env.SKATTEVERKET_SYSTEM_SCOPES ?? 'ska momsdeklaration obr'
  return raw.split(/\s+/).filter(Boolean)
}

/**
 * API gateway keys (the Client_Id/Client_Secret headers) for system-mode
 * calls. Skatteverket issues gateway keys per application, and the Client
 * Credentials connection with an utpekad organisationslegitimation is an
 * application of its own: its calls must carry its keys, not the BankID
 * application's. Both or neither: a lone id or secret falls back to the
 * shared SKATTEVERKET_APIGW_* pair rather than mixing two applications.
 */
export function getSystemApiGwCredentials(): { clientId: string; clientSecret: string } | null {
  const clientId = process.env.SKATTEVERKET_SYSTEM_APIGW_CLIENT_ID
  const clientSecret = process.env.SKATTEVERKET_SYSTEM_APIGW_CLIENT_SECRET
  return clientId && clientSecret ? { clientId, clientSecret } : null
}

/** Accounted's own org number: what the end company grants behorighet to. */
export function getOmbudOrgNumber(): string | null {
  return process.env.SKATTEVERKET_OMBUD_ORG_NUMBER ?? null
}

/**
 * PEM material arrives base64-wrapped: env var UIs (Vercel included) mangle
 * raw newlines, so the PEM is base64-encoded once more for transport.
 */
function decodePemEnv(name: string): string | null {
  const raw = process.env[name]
  if (!raw) return null
  try {
    const decoded = Buffer.from(raw, 'base64').toString('utf8')
    return decoded.includes('-----BEGIN') ? decoded : null
  } catch {
    // Not base64 PEM: read as not configured, which the status endpoint reports.
    return null
  }
}

export function getSystemCertPem(): string | null {
  return decodePemEnv('SKATTEVERKET_SYSTEM_CERT_PEM_B64')
}

export function getSystemKeyPem(): string | null {
  return decodePemEnv('SKATTEVERKET_SYSTEM_KEY_PEM_B64')
}

export function getSystemKeyPassphrase(): string | null {
  return process.env.SKATTEVERKET_SYSTEM_KEY_PASSPHRASE ?? null
}

export function getSystemCaPem(): string | null {
  return decodePemEnv('SKATTEVERKET_SYSTEM_CA_PEM_B64')
}

/** The root Skatteverket's G5 hierarchy chains to, as Node's own store holds it. */
const G5_ROOT_SUBJECT = 'CN=DigiCert TLS RSA4096 Root G5'

let g5Root: string | null | undefined
function skatteverketG5Root(): string | null {
  if (g5Root === undefined) {
    g5Root = tls.rootCertificates.find((pem) => new crypto.X509Certificate(pem).subject.includes(G5_ROOT_SUBJECT)) ?? null
  }
  return g5Root
}

/**
 * The roots the token call trusts when a CA is configured: that CA, plus
 * the root of Skatteverket's new chain.
 *
 * Node's `ca` option replaces the default list ("If specified, the default
 * list would be completely replaced (instead of being concatenated) by the
 * certificates in the ca option", Node's tls docs). A configured CA holding
 * today's chain alone would stop every token call when Skatteverket moves
 * its APIs to the G5 hierarchy shortly after 1 February 2027 (Utvecklar-
 * portalen, "Ny CA-kedja för Skatteverkets API:er", 2026-12-09: "senast den
 * 1 februari säkerställa att hela G5-hierarkin är betrodd i din truststore",
 * "Rotcertifikat: DigiCert TLS RSA4096 Root G5", "Även andra CA-kedjor inom
 * G5-hierarkin kan komma att användas"). Every chain in that hierarchy ends
 * in the G5 root, so the configured CA keeps its narrow trust and gains only
 * that root, taken from Node's own store, never every public root.
 * undefined, Node's defaults, when no CA is configured.
 */
export function getSystemTrustedCas(): string[] | undefined {
  const configured = getSystemCaPem()
  if (!configured) return undefined
  const g5 = skatteverketG5Root()
  return g5 ? [configured, g5] : [configured]
}

/**
 * True when enough configuration exists for the system flow to mint tokens.
 * The stub mechanism needs no certificate (tests and local development).
 */
export function isSystemAuthConfigured(): boolean {
  if (getSystemAuthMode() === 'off') return false
  if (getSystemAuthMechanism() === 'stub') return true
  return Boolean(getSystemTokenUrl() && getSystemCertPem() && getSystemKeyPem())
}

export interface SystemCertInfo {
  subject: string
  notAfter: string
  daysUntilExpiry: number
  expiresSoon: boolean
}

const CERT_EXPIRY_WARNING_DAYS = 30

/**
 * Parse the configured certificate for expiry surfacing in the status
 * endpoint. Returns null when no certificate is configured or it cannot be
 * parsed (a parse failure will surface at token minting anyway).
 */
export function getSystemCertInfo(): SystemCertInfo | null {
  const pem = getSystemCertPem()
  if (!pem) return null
  try {
    const cert = new crypto.X509Certificate(pem)
    const notAfterMs = new Date(cert.validTo).getTime()
    const daysUntilExpiry = Math.floor((notAfterMs - Date.now()) / (24 * 60 * 60 * 1000))
    return {
      subject: cert.subject,
      notAfter: new Date(notAfterMs).toISOString(),
      daysUntilExpiry,
      expiresSoon: daysUntilExpiry <= CERT_EXPIRY_WARNING_DAYS,
    }
  } catch {
    // Unparseable certificate: token minting fails on it and says so (see above).
    return null
  }
}
