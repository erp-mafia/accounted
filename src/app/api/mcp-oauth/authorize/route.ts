import crypto from 'crypto'
import { createClient } from '@/lib/supabase/server'
import { NextResponse } from 'next/server'
import type { SupabaseClient, User } from '@supabase/supabase-js'
import { createAuthCode } from '@/lib/auth/oauth-codes'
import { mfaStepUpApplies, shouldEnforceMfa } from '@/lib/auth/mfa'
import { getActiveCompanyId } from '@/lib/company/context'
import {
  listUserCompaniesForPicker,
  parseCompanyAccessChoices,
  resolveCompanySelection,
  type PickerCompany,
} from '@/lib/company/company-picker'
import { getBranding } from '@/lib/branding/service'
import { STANDALONE_HEADING_CSS } from '@/lib/branding/standalone-page-css'
import {
  builtInCallbackNeedsNavigationPage,
  builtInOnwardOrigins,
  capScopesForRole,
  lookupCompanyRole,
  nativeAppScheme,
  resolveRedirectUri,
  type BuiltInProvider,
  type RedirectUriResolution,
} from '@/lib/auth/oauth-allowlist'
import { isInvoicerRole } from '@/lib/auth/invoicer-role'
import { refuseForeignPartnerClientId } from '@/lib/auth/oauth-client-auth'
import { unreadRfc6749Response } from '@/lib/auth/credential-unread'
import { resolveDiscoveryBaseUrl } from '@/lib/api/v1/base-url'
import { PROPOSALS_PLACE_SV } from '@/lib/pending-operations/proposals-place'
import { requestCspNonce } from '@/lib/security/csp'
import {
  ALL_SCOPES,
  API_KEY_SCOPES,
  DEFAULT_OAUTH_SCOPES,
  SCOPE_GROUPS,
  STAGING_SCOPES,
  findStageApproveConflict,
  scopeKind,
  validateScopes,
  type ApiKeyScope,
} from '@/lib/auth/api-keys'
import { toError } from '@/lib/errors/to-error'
import { createLogger } from '@/lib/logger'
import { readFormOr400 } from '@/lib/api/read-form'

const log = createLogger('mcp-oauth/authorize')

/**
 * OAuth 2.0 Authorization Endpoint.
 *
 * GET  → show consent page (or redirect to login)
 * POST → process consent, create auth code, redirect to callback
 *
 * The API key is NOT created here: it's created in the token endpoint
 * after PKCE verification, preventing orphaned keys on abandoned flows.
 */

type ScopeParseResult =
  | { kind: 'ok'; scopes: ApiKeyScope[] | undefined }
  | { kind: 'invalid_scope'; description: string }

/**
 * Parse the OAuth `scope` query param (RFC 6749 §3.3, space-delimited list)
 * into the subset of API_KEY_SCOPES the client is asking for. Used to drive
 * pre-checked defaults on the consent UI; the user's actual grant comes from
 * their checkbox selection.
 *
 * Returns:
 *   - { ok, scopes: undefined } when no scope param was supplied: the consent
 *     UI offers ALL_SCOPES and pre-checks all of them except
 *     pending_operations:approve (one-click consent; the empty-selection POST
 *     fallback stays read-only).
 *   - { ok, scopes: [...] } when at least one valid scope was requested.
 *   - { invalid_scope } when a scope param was supplied but every value was
 *     unknown: refusing the request is safer than silently dropping it back
 *     to defaults the caller didn't ask for (V10.2.6).
 *
 * Marker scopes carry no granular request and are dropped before parsing:
 * `mcp`, the one scope discovery advertises (Claude sends it bare), and
 * `offline_access`, which Gemini adds to ask for a refresh token (every
 * grant gets one anyway). A request of markers only is the same as no scope.
 */
const MARKER_SCOPES: ReadonlySet<string> = new Set(['mcp', 'offline_access'])

function parseRequestedScopes(scopeParam: string | null): ScopeParseResult {
  if (!scopeParam) return { kind: 'ok', scopes: undefined }
  const requested = scopeParam.split(/\s+/).filter((s) => s && !MARKER_SCOPES.has(s))
  if (requested.length === 0) return { kind: 'ok', scopes: undefined }
  const valid = requested.filter((s): s is ApiKeyScope => s in API_KEY_SCOPES)
  if (valid.length === 0) {
    return {
      kind: 'invalid_scope',
      description: 'none of the requested scopes are recognised',
    }
  }
  return { kind: 'ok', scopes: valid }
}

/**
 * Sign the scope payload so a tampered POST cannot widen the grant
 * displayed at GET. The HMAC binds the originally requested scope param to
 * the consent page that the user actually saw (V10.3.1).
 *
 * Derived from SUPABASE_SERVICE_ROLE_KEY: same root secret the auth-code
 * AEAD uses, so deploying the OAuth surface doesn't require a separate
 * signing key. Missing env vars cause /authorize to fail closed.
 */
function getScopeSigningKey(): Buffer {
  const secret = process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!secret) throw new Error('SUPABASE_SERVICE_ROLE_KEY is required for OAuth scope binding')
  return crypto.createHash('sha256').update(`oauth-scope:${secret}`).digest()
}

function signScopeBinding(scopeParam: string): string {
  return crypto.createHmac('sha256', getScopeSigningKey()).update(scopeParam).digest('base64url')
}

function verifyScopeBinding(scopeParam: string, signature: string): boolean {
  if (typeof signature !== 'string' || signature.length === 0) return false
  const expected = signScopeBinding(scopeParam)
  const expectedBuf = Buffer.from(expected, 'base64url')
  let presentedBuf: Buffer
  try {
    presentedBuf = Buffer.from(signature, 'base64url')
  } catch {
    // A signature that does not decode cannot match: refused, never accepted.
    return false
  }
  if (expectedBuf.length !== presentedBuf.length) return false
  return crypto.timingSafeEqual(expectedBuf, presentedBuf)
}

// The login and step-up redirects are built on the same base as the iss this
// route returns (resolveDiscoveryBaseUrl), never on request.url's origin.
// Behind a reverse proxy the standalone Next.js server sees its own bind
// address in request.url (http://0.0.0.0:3000 by default), so an
// origin-relative redirect sends the browser to an unreachable host and the
// connector's OAuth popup dies on the first unauthenticated hit.
/**
 * An anonymous visitor (the sandbox, /sandbox) has no account to answer for
 * the long-lived key a consent mints, so it is refused here rather than sent
 * to /login, which would find a session and could send it straight back.
 */
function refuseAnonymousConsent(user: { is_anonymous?: boolean }): Response | null {
  if (!user.is_anonymous) return null
  return NextResponse.json(
    { error: 'access_denied', error_description: 'Create an account to connect an agent: a sandbox visit has none.' },
    { status: 403 },
  )
}

async function buildLoginRedirect(request: Request): Promise<Response> {
  const url = new URL(request.url)
  const next = `${url.pathname}${url.search}`
  return NextResponse.redirect(
    new URL(`/login?next=${encodeURIComponent(next)}`, await resolveDiscoveryBaseUrl(request))
  )
}

/**
 * Consent here mints a long-lived API key at /token, and that key bypasses
 * MFA on every subsequent call: so the consent session itself must be AAL2.
 * The middleware MFA gate deliberately exempts /api/mcp-oauth/* (the token
 * endpoint is Bearer-only), which makes this route responsible for its own
 * step-up. Returns null when the session is AAL2, or when the user has no
 * verified factor and enrolment is not forced; otherwise a redirect to
 * /mfa/verify (factor enrolled, session still AAL1) or /mfa/enroll (no factor
 * while NEXT_PUBLIC_REQUIRE_MFA forces enrolment) that returns to this
 * authorize URL. A user with a factor is stepped up whatever the flag says
 * (mfaStepUpApplies): the key this consent mints must never come out of a
 * password-only session of an enrolled account.
 *
 * The enrollment leg matters for accounts created inside the OAuth popup
 * (issue #1814): the middleware only forces enrollment once a company exists,
 * so a brand-new password account would otherwise consent at AAL1 and mint an
 * MFA-exempt key for an account with no second factor. BankID-linked accounts
 * are exempt, same as everywhere else.
 */
async function requireAal2(
  supabase: SupabaseClient,
  user: User,
  request: Request,
): Promise<Response | null> {
  if (!mfaStepUpApplies(user)) return null
  const url = new URL(request.url)
  const returnTo = `${url.pathname}${url.search}`
  const stepUp = async (page: '/mfa/verify' | '/mfa/enroll') =>
    NextResponse.redirect(
      new URL(
        `${page}?returnTo=${encodeURIComponent(returnTo)}`,
        await resolveDiscoveryBaseUrl(request),
      ),
    )

  // Only a positive "this session is AAL2" answer lets consent through. A
  // failed or empty assurance lookup is treated as AAL1 (verify page), never
  // as "no MFA needed": the alternative would mint an MFA-exempt key on a
  // transient auth error.
  const { data: aal, error: aalError } = await supabase.auth.mfa.getAuthenticatorAssuranceLevel()
  if (aalError || !aal) return stepUp('/mfa/verify')
  if (aal.currentLevel === 'aal2') return null
  if (aal.nextLevel === 'aal2') return stepUp('/mfa/verify')

  // nextLevel below aal2 should mean no verified factor exists, but nextLevel
  // is computed from the cookie's copy of the factor list, which whoever
  // holds the password can edit. So "no factor" is confirmed with the auth
  // server before consent may pass at AAL1, and an unanswered lookup fails
  // closed to the verify page. A factor found there means step up, never
  // enroll a second one. Without one, enrol only while enrolment is forced:
  // mirrors the middleware gate (lib/supabase/middleware.ts), which skips
  // zero-company users and so never ran for an account created inside the
  // popup.
  const { data: factors, error: factorsError } = await supabase.auth.mfa.listFactors()
  if (factorsError || !factors) return stepUp('/mfa/verify')
  const hasVerifiedFactor = [...(factors.all ?? []), ...(factors.totp ?? [])].some(
    (f) => f.status === 'verified',
  )
  if (hasVerifiedFactor) return stepUp('/mfa/verify')
  return shouldEnforceMfa(user) ? stepUp('/mfa/enroll') : null
}

async function errorRedirect(request: Request, redirectUri: string, state: string | null, error: string, desc: string): Promise<Response> {
  const url = new URL(redirectUri)
  url.searchParams.set('error', error)
  url.searchParams.set('error_description', desc)
  if (state) url.searchParams.set('state', state)
  // RFC 9207: identify the issuer in every authorization response so clients
  // can detect mix-up attacks. Must equal the issuer that discovery
  // advertised for the host the client connected through.
  url.searchParams.set('iss', await resolveDiscoveryBaseUrl(request))
  return toCallback(url, redirectUri)
}

/**
 * Sends the browser to the client's callback with the authorization response.
 * 303 See Other: forces the browser to GET the callback URL, even when this
 * handler was reached via POST. NextResponse.redirect() defaults to 307,
 * which preserves POST and causes Claude's callback to return 405.
 *
 * A callback that forwards to origins the consent page's form-action cannot
 * name gets a page that navigates there itself (see
 * builtInCallbackNeedsNavigationPage): no-store, so the code is not cached,
 * and no referrer, so the consent URL is not passed on.
 */
function toCallback(target: URL, redirectUri: string): Response {
  if (!builtInCallbackNeedsNavigationPage(redirectUri)) {
    return NextResponse.redirect(target.toString(), 303)
  }
  const href = escapeHtml(target.toString())
  const html = `<!DOCTYPE html>
<html lang="sv">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="refresh" content="0;url=${href}">
  <title>Skickar dig vidare</title>
</head>
<body>
  <p>Skickar dig tillbaka till appen. Händer inget? <a href="${href}">Fortsätt</a></p>
</body>
</html>`
  return new Response(html, {
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Security-Policy': "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    },
  })
}

/**
 * GET /api/mcp-oauth/authorize: show consent page
 */
export async function GET(request: Request) {
  const url = new URL(request.url)
  const redirectUri = url.searchParams.get('redirect_uri')
  // state is read only to echo it on error redirects issued from GET;
  // code_challenge is carried through to the POST handler via the form
  // action's url.search and validated there.
  const state = url.searchParams.get('state')
  const codeChallengeMethod = url.searchParams.get('code_challenge_method') || 'S256'
  const responseType = url.searchParams.get('response_type')
  const scopeParam = url.searchParams.get('scope')

  if (responseType !== 'code') {
    return NextResponse.json(
      { error: 'unsupported_response_type' },
      { status: 400 }
    )
  }

  if (!redirectUri) {
    return NextResponse.json(
      { error: 'invalid_request', error_description: 'redirect_uri is required' },
      { status: 400 }
    )
  }

  if (codeChallengeMethod !== 'S256') {
    return NextResponse.json(
      { error: 'invalid_request', error_description: 'Only S256 code_challenge_method is supported' },
      { status: 400 }
    )
  }

  // Parse the requested scopes up front so the consent display reflects the
  // exact grant. Reject early if the client sent only unknown scopes (V10.2.6).
  const parsed = parseRequestedScopes(scopeParam)
  if (parsed.kind === 'invalid_scope') {
    return NextResponse.json(
      { error: 'invalid_scope', error_description: parsed.description },
      { status: 400 }
    )
  }

  // Check if user is logged in
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()

  if (!user) {
    return buildLoginRedirect(request)
  }
  const anonymous = refuseAnonymousConsent(user)
  if (anonymous) return anonymous

  const mfaRedirect = await requireAal2(supabase, user, request)
  if (mfaRedirect) return mfaRedirect

  // Validate redirect_uri against the allowlist (prevents open redirect) and
  // resolve who the client is. DB-registered URIs are bound to the consenting
  // user: only their own or a colleague's registration counts, so a stranger
  // cannot register a callback and phish consent from every account on the
  // instance (SOC 2 CC6.1).
  const resolution = await resolveRedirectUri(redirectUri, undefined, { consentingUserId: user.id })
  if (!resolution.allowed) {
    // Never a redirect: the URI is not checked.
    if (resolution.unavailable) return unreadRfc6749Response('The redirect_uri', resolution.unavailable)
    return NextResponse.json(
      { error: 'invalid_request', error_description: 'redirect_uri is not allowed' },
      { status: 400 }
    )
  }

  // A partner client that holds a secret is confidential and its client_id
  // is its slug: consent is never shown for its callback under another one.
  if (resolution.kind === 'partner') {
    const refusal = await refuseForeignPartnerClientId(resolution.slug, url.searchParams.get('client_id'))
    if (refusal) return refusal
  }

  // null for an account with no company yet (signed up from the OAuth popup,
  // issue #1814): consent still goes through, the key is minted unbound and
  // binds itself once the company exists. The page says so instead of
  // showing a company name.
  const companyId = await getActiveCompanyId(supabase, user.id)

  let companyName: string | null = null
  let role: string | null = null
  if (companyId) {
    const { data: settings } = await supabase
      .from('company_settings')
      .select('company_name')
      .eq('company_id', companyId)
      .single()
    companyName = settings?.company_name || user.email || null

    // The user's role in the company shown on this page caps what the page
    // may offer (viewer = read-only). A failed lookup is a hard stop, not a
    // silent downgrade or widening.
    const lookup = await lookupCompanyRole(supabase, user.id, companyId)
    if (lookup.error) {
      log.error('company role lookup failed', toError(lookup.error))
      return NextResponse.json(
        { error: 'server_error', error_description: 'Could not resolve your role in the company' },
        { status: 500 }
      )
    }
    role = lookup.role
  }

  // Every non-archived company the user belongs to, active first. With two
  // or more the page renders a company picker (every company pre-set to read
  // and write, so one-click consent stays one click); with one the page is
  // unchanged. A failed listing
  // is a hard stop: rendering the single-company page would mint an
  // unrestricted key without showing the user what it reaches.
  let pickerCompanies: PickerCompany[] = []
  if (companyId) {
    try {
      pickerCompanies = await listUserCompaniesForPicker(supabase, user.id, {
        activeCompanyId: companyId,
      })
    } catch (err) {
      log.error('picker companies read failed', toError(err))
      return NextResponse.json(
        { error: 'server_error', error_description: 'Could not resolve your companies' },
        { status: 500 }
      )
    }
  }
  const showCompanyPicker = pickerCompanies.length >= 2

  const appName = escapeHtml(getBranding().appName)
  const appNameLower = escapeHtml(getBranding().appName.toLowerCase())

  // Client identity and the host the browser will be sent to after consent.
  // Both are shown unconditionally so a look-alike registration cannot pass
  // for Claude and the user always sees where the code is going. A native
  // app's callback has no host (se.example.app:/cb), so its scheme, the app's
  // own reverse domain name, is what the page names instead.
  const client = describeClient(resolution)
  const redirectHost = nativeAppScheme(redirectUri) ?? new URL(redirectUri).host
  const clientRowsHtml = `<div class="fact">
        <span class="fact-label">Klient</span>
        <span class="fact-value">${escapeHtml(client.name)} <span class="fact-tag${client.verified ? ' verified' : ''}">${escapeHtml(client.tag)}</span></span>
      </div>
      <div class="fact">
        <span class="fact-label">Skickar dig vidare till</span>
        <span class="fact-value fact-host">${escapeHtml(redirectHost)}</span>
      </div>`

  // With the picker on the page the company block below replaces this row:
  // two "Företag" labels for the same choice would read as a contradiction.
  const accountRowHtml = showCompanyPicker
    ? ''
    : companyName
      ? `<div class="fact">
        <span class="fact-label">Företag</span>
        <span class="fact-value">${escapeHtml(companyName)}</span>
      </div>`
      : `<div class="fact">
        <span class="fact-label">Konto</span>
        <span class="fact-value">${escapeHtml(user.email ?? '')}</span>
      </div>`
  const companyPickerHtml = showCompanyPicker
    ? renderCompanyPicker(pickerCompanies, companyId)
    : ''
  const noCompanyNoteHtml = companyId
    ? ''
    : `<p class="note">Du har inget företag i ${appNameLower} ännu. Du kan ansluta ändå: skapa företaget i appen så använder anslutningen det automatiskt, utan att du behöver ansluta på nytt.</p>`

  // CSP nonce for the inline consent UI controls. A nonce-bound script-src
  // makes the inline block executable while keeping the rest of the page
  // immune to script injection: without this the consent page is
  // incompatible with a strict CSP and counts as unsafe-inline (ASVS V3.3,
  // SOC 2 CC6.1). Fresh per request: the proxy's own nonce for this request,
  // so the script runs under the proxy's CSP header as well as under the one
  // set below (a self-hosted `next start` delivers only the proxy's).
  const cspNonce = requestCspNonce(request.headers)

  // Bind the requested scope to the consent display. The HMAC signature is
  // verified on POST so a tampered form submission cannot widen the grant
  // beyond what the user actually saw (V10.3.1).
  const scopeBindingValue = scopeParam ?? ''
  const scopeBindingSignature = signScopeBinding(scopeBindingValue)

  // Three inputs shape the consent UI:
  //
  //   - Ceiling: the client's requested scopes (RFC 6749 §3.3 strict
  //     least-privilege), or ALL_SCOPES when it passed none (or only the
  //     legacy `mcp` marker, Claude's connector today), then capped to what
  //     the user's role in the selected company permits (viewer = read-only).
  //     Rows outside the ceiling are not rendered; the POST handler enforces
  //     the same bound server-side.
  //   - Pre-checked, built-in client (Claude, ChatGPT, localhost): the whole
  //     ceiling EXCEPT pending_operations:approve. One-click consent came from
  //     the product decision of 2026-08-26 (the read-only default killed the
  //     agent flow with an insufficient-scope dead-end mid-chat); the operator
  //     decision of 2026-10-03 (issue #3408, option B) took approve out of
  //     that default, so a default connection leaves the final approval of
  //     what is staged over MCP with a human (what a write is over REST: the
  //     warn box below). A user who wants the agent to
  //     approve its own proposals ticks approve themselves, and only then does
  //     the page show the segregation-of-duties sentence and /token record the
  //     acknowledgement. The approve box stays unfolded in the warn box's
  //     Godkänn line, the rest of the scope list stays on the page (collapsed
  //     but expandable) with every row untickable, the warn box explains each
  //     level above the button, and the grant is revocable under
  //     Agenter › Koppla en agent. RFC 6749 §3.3 lets the resource owner
  //     authorise the set presented; the consent is the click on a page that
  //     shows exactly that set.
  //   - Pre-checked, DB-registered client: only what it explicitly asked for,
  //     or the :read scopes when it asked for nothing. Write and approve
  //     scopes stay unticked until the user opts in: a registration is just a
  //     URL some member typed into settings, not a vetted integration.
  //   - Approve is never pre-checked, whoever the client is and whatever it
  //     asked for: a client's scope request is not the user's choice, and
  //     DEFAULT_OAUTH_SCOPES (lib/auth/scope-catalog.ts) requires approval
  //     scopes to be affirmatively ticked by the user.
  const clientCeiling: ApiKeyScope[] = parsed.scopes ?? [...ALL_SCOPES]
  const roleCapped = companyId ? capScopesForRole(clientCeiling, role) : clientCeiling
  if (roleCapped.length === 0) {
    return errorRedirect(
      request,
      redirectUri,
      state,
      'invalid_scope',
      'None of the requested scopes are available to your role in this company'
    )
  }
  const roleLimited = roleCapped.length < clientCeiling.length
  const grantCeiling = new Set<ApiKeyScope>(roleCapped)
  const preChecked = new Set<ApiKeyScope>(
    (resolution.kind === 'built_in' || parsed.scopes
      ? roleCapped
      : roleCapped.filter((s) => scopeKind(s) === 'read')
    ).filter((s) => s !== 'pending_operations:approve')
  )
  const allPreChecked = preChecked.size === grantCeiling.size
  const preCheckedHasWrite = [...preChecked].some((s) => scopeKind(s) === 'write')
  const ceilingHasWrite = roleCapped.some((s) => scopeKind(s) === 'write')
  const ceilingHasStaging = roleCapped.some((s) => STAGING_SCOPES.includes(s))
  // skatteverket:write has no REST route: its two MCP tools stage for every client.
  const ceilingWritesDirectly = roleCapped.some((s) => STAGING_SCOPES.includes(s) && s !== 'skatteverket:write')
  const approveOffered = grantCeiling.has('pending_operations:approve')
  // Approve is the one choice the user makes themselves, so its box sits
  // unfolded in the warn box's Godkänn line (below) and the fold holds the
  // rest. A fold left with no rows (a client that asked for approve alone)
  // is not rendered.
  const foldCeiling = new Set([...grantCeiling].filter((s) => s !== 'pending_operations:approve'))
  const scopeCheckboxesHtml = renderScopeCheckboxes(preChecked, foldCeiling)

  // preCheckedHasWrite implies the client-or-built-in branch above, so
  // preChecked is then the ceiling minus approve: "allt utom Godkänn". A
  // client that asked for approve alone gets nothing pre-checked and no fold;
  // a fold with nothing pre-checked opens.
  const nothingPreChecked = preChecked.size === 0
  const ledeHtml = !ceilingHasWrite
    ? `${escapeHtml(client.name)} begär läsåtkomst till ditt ${appNameLower}-konto. Inga skrivbehörigheter ingår.`
    : allPreChecked
      ? `${escapeHtml(client.name)} begär åtkomst till ditt ${appNameLower}-konto. Alla behörigheter är förvalda.`
      : nothingPreChecked
        ? `${escapeHtml(client.name)} begär åtkomst till ditt ${appNameLower}-konto. Inget är förvalt: välj själv nedan vad ${escapeHtml(client.shortName)} ska få göra.`
        : preCheckedHasWrite
          ? `${escapeHtml(client.name)} begär åtkomst till ditt ${appNameLower}-konto. Allt utom Godkänn är förvalt; Godkänn väljer du själv nedan.`
          : `${escapeHtml(client.name)} begär åtkomst till ditt ${appNameLower}-konto. Endast läsbehörigheter är förvalda: övriga behörigheter väljer du själv nedan.`
  const roleNoteHtml = roleLimited
    ? `<p class="note">${isInvoicerRole(role)
        ? 'Din roll i företaget är Fakturering, så bara behörigheter för kunder, fakturor och artiklar kan ges här.'
        : 'Din roll i företaget är läsare, så bara läsbehörigheter kan ges här.'}</p>`
    : ''
  const summaryHintHtml = allPreChecked
    ? 'Alla förvalda &middot; visa och justera'
    : nothingPreChecked
      ? 'Inget förvalt &middot; välj nedan'
      : preCheckedHasWrite
        ? 'Allt utom Godkänn förvalt &middot; visa och justera'
        : 'Endast läs förvalt &middot; visa och justera'

  // The warn box says what each level on offer means in plain words (issue
  // #3408): read changes nothing, approve lets the agent approve its own
  // proposals with no review. What write means depends on the door the client
  // uses. Over MCP bookkeeping becomes proposals the user approves (the write
  // scopes also carry a few direct, non-ledger writes such as document
  // uploads, so the line says so). The same key also opens the REST API,
  // where a write scope alone posts (POST .../journal-entries/{id}/commit), so
  // a client not known to work over MCP is said to post directly. This line is
  // the only place on the page that says who approves a write. Nothing in it
  // promises a review that the approve box can take away. It also says how
  // to change the level later: scopes cannot be edited on an existing key
  // (PATCH /api/settings/api-keys/[id] excludes them by design), so the way
  // is to disconnect and connect again.
  const agentName = escapeHtml(client.shortName)
  // Each example stands only when its scope is on offer: the commit route takes bookkeeping:write, an upload documents:write.
  const postingExample = grantCeiling.has('bookkeeping:write') ? ', till exempel bokföra verifikat' : ''
  const directExample = grantCeiling.has('documents:write') ? ', som att ladda upp underlag,' : ''
  // The invoicing role reads no books and approves nothing, its own proposals included.
  const [subject, approver] = isInvoicerRole(role)
    ? ['kunder, fakturor och artiklar', 'någon annan i företaget']
    : ['bokföringen', 'du']
  const levelLinesHtml = [
    `<li><strong>Läs:</strong> ${agentName} kan läsa och svara på frågor om ${subject} men ändrar inget.</li>`,
    !ceilingHasStaging
      ? ''
      : worksOverMcp(resolution) || !ceilingWritesDirectly
        ? `<li><strong>Skriv:</strong> ${agentName} förbereder bokföring som förslag som ${approver} godkänner under ${PROPOSALS_PLACE_SV}. Enklare saker${directExample} görs direkt.</li>`
        : `<li><strong>Skriv:</strong> ${agentName} kan göra ändringar direkt${postingExample}, utan att du godkänner dem först. Det som i stället läggs som förslag godkänner ${approver} under ${PROPOSALS_PLACE_SV}.</li>`,
    approveOffered
      ? `<li class="warn-choice"><input type="checkbox" id="${scopeInputId('pending_operations:approve')}" name="scopes" value="pending_operations:approve" data-kind="write"><label for="${scopeInputId('pending_operations:approve')}"><strong>Godkänn:</strong> ${agentName} får godkänna sina egna förslag och då bokförs det utan din granskning.</label></li>`
      : '',
  ].join('')
  // Segregation of duties: a key that can both stage and approve lets the
  // agent commit bookkeeping without a human review in the app. Mirrors
  // app/api/settings/api-keys, where the same combination needs an explicit
  // acknowledgement. The sentence is rendered visible whenever the ceiling
  // allows the combination, and the inline script hides it on load and keeps
  // it hidden until the user has actually ticked approve together with a
  // staging scope (data-staging marks STAGING_SCOPES). That is exactly when
  // the token route records the consent click as the acknowledgement
  // (findStageApproveConflict over the granted scopes). Visible by default
  // fails toward showing: without the script (JavaScript off, script blocked)
  // the user still reads the rule before a click that may be recorded as
  // consent to it, so the wording holds whether or not approve is ticked.
  const sodNoteHtml = findStageApproveConflict(roleCapped)
    ? `<p class="warn-sod" id="sod-note">När Godkänn är valt kan ${agentName} både förbereda och godkänna bokföring utan din granskning, och ditt klick på Tillåt åtkomst registreras då som ditt medgivande till det.</p>`
    : ''

  // Render consent page
  const html = `<!DOCTYPE html>
<html lang="sv">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="translate" content="no">
  <meta name="color-scheme" content="light">
  <title>Anslut MCP-klient: ${appNameLower}</title>
  <style>
    :root {
      --bg: hsl(43 26% 95%);
      --surface: hsl(0 0% 100%);
      --secondary: hsl(38 36% 35% / 0.1);
      --secondary-hover: hsl(38 36% 35% / 0.14);
      --muted: hsl(38 36% 35% / 0.07);
      --border: hsl(36 22% 9% / 0.1);
      --border-strong: hsl(36 22% 9% / 0.22);
      --fg: hsl(38 21% 7%);
      --fg-muted: hsl(40 3% 44%);
      --fg-faint: hsl(40 3% 44%);
      --primary: hsl(36 22% 9% / 0.88);
      --primary-hover: hsl(36 22% 9% / 0.8);
      --warning: hsl(38 55% 50%);
      --warning-bg: hsl(38 60% 96%);
      --warning-border: hsl(38 45% 82%);
      --warning-fg: hsl(28 60% 28%);
      --warm-accent: hsl(38 45% 52%);
      --ring: hsl(215 100% 44% / 0.7);
    }
    * { margin: 0; padding: 0; box-sizing: border-box; }
    html { -webkit-text-size-adjust: 100%; }
    body {
      font-family: Inter, -apple-system, system-ui, 'Segoe UI', sans-serif;
      background: var(--bg);
      color: var(--fg);
      display: flex;
      align-items: flex-start;
      justify-content: center;
      min-height: 100vh;
      padding: 4rem 1.5rem 3rem;
      font-size: 14px;
      line-height: 1.5;
      -webkit-font-smoothing: antialiased;
      -moz-osx-font-smoothing: grayscale;
    }
    .card {
      background: var(--surface);
      box-shadow: 0 0 0 0.5px hsl(36 22% 9% / 0.07), 0 1px 2px 0 hsl(36 22% 9% / 0.04);
      border-radius: 12px;
      padding: 2.5rem;
      max-width: 960px;
      width: 100%;
    }
    .scope-groups {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      column-gap: 1.5rem;
      row-gap: 0;
      align-items: start;
    }
    @media (max-width: 720px) {
      .card { padding: 1.5rem; }
      .scope-groups { grid-template-columns: 1fr; column-gap: 0; }
    }
    ${STANDALONE_HEADING_CSS}
    .lede {
      font-size: 0.875rem;
      color: var(--fg-muted);
      line-height: 1.55;
      margin-bottom: 1.5rem;
    }
    .facts {
      background: var(--muted);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 0 0.875rem;
      margin-bottom: 1.75rem;
    }
    .fact {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.75rem;
      padding: 0.625rem 0;
    }
    .fact + .fact { border-top: 1px solid var(--border); }
    .fact-label {
      font-size: 0.6875rem;
      font-weight: 500;
      text-transform: uppercase;
      letter-spacing: 0.08em;
      color: var(--fg-faint);
      flex-shrink: 0;
    }
    .fact-value {
      font-size: 0.875rem;
      font-weight: 500;
      color: var(--fg);
      text-align: right;
      word-break: break-word;
    }
    .fact-host {
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 0.8125rem;
    }
    .fact-tag {
      display: inline-block;
      margin-left: 0.375rem;
      font-size: 0.625rem;
      font-weight: 500;
      text-transform: uppercase;
      letter-spacing: 0.06em;
      padding: 0.0625rem 0.375rem;
      border-radius: 4px;
      background: var(--secondary);
      color: var(--fg-muted);
      border: 1px solid var(--border-strong);
      vertical-align: middle;
    }
    .fact-tag.verified {
      background: hsl(140 40% 94%);
      color: hsl(150 45% 24%);
      border-color: hsl(140 35% 78%);
    }
    .note {
      font-size: 0.8125rem;
      color: var(--fg-muted);
      line-height: 1.55;
      margin: -1rem 0 1.75rem;
    }
    .scopes-details {
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 0 0.875rem;
      background: var(--surface);
    }
    .scopes-details summary {
      display: flex;
      align-items: center;
      gap: 0.5rem;
      padding: 0.75rem 0;
      cursor: pointer;
      list-style: none;
    }
    .scopes-details summary::-webkit-details-marker { display: none; }
    .scopes-details summary:focus-visible {
      outline: 2px solid var(--ring);
      outline-offset: 2px;
      border-radius: 6px;
    }
    .scopes-summary-hint {
      flex: 1;
      text-align: right;
      font-size: 0.75rem;
      color: var(--fg-faint);
    }
    .scopes-chevron {
      width: 14px;
      height: 14px;
      color: var(--fg-faint);
      transition: transform 150ms;
      flex-shrink: 0;
    }
    .scopes-details[open] .scopes-chevron { transform: rotate(90deg); }
    .scopes-details[open] summary { border-bottom: 1px solid var(--border); }
    .scopes-details .scope-groups { padding-bottom: 0.5rem; }
    .scopes-header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      padding: 0.625rem 0;
      margin-bottom: 0.25rem;
      border-bottom: 1px solid var(--border);
    }
    .scopes-title {
      font-size: 0.6875rem;
      font-weight: 500;
      text-transform: uppercase;
      letter-spacing: 0.08em;
      color: var(--fg-muted);
    }
    .scopes-controls {
      display: flex;
      gap: 0.25rem;
    }
    .scopes-controls button {
      padding: 0.3125rem 0.625rem;
      font-family: inherit;
      font-size: 0.6875rem;
      font-weight: 500;
      color: var(--fg-muted);
      background: transparent;
      border: 1px solid var(--border);
      border-radius: 6px;
      cursor: pointer;
      transition: background 150ms, color 150ms, border-color 150ms;
    }
    .scopes-controls button:hover {
      background: var(--secondary);
      color: var(--fg);
      border-color: var(--border-strong);
    }
    .scopes-controls button:focus-visible {
      outline: 2px solid var(--ring);
      outline-offset: 2px;
    }
    .scope-group {
      padding: 0.375rem 0 0.75rem;
    }
    .scope-group-title {
      font-size: 0.6875rem;
      font-weight: 500;
      text-transform: uppercase;
      letter-spacing: 0.08em;
      color: var(--fg-faint);
      padding: 0.625rem 0 0.25rem;
    }
    .scope-row {
      display: flex;
      gap: 0.75rem;
      padding: 0.5rem;
      margin: 0 -0.5rem;
      align-items: flex-start;
      border-radius: 6px;
      transition: background 150ms;
    }
    .scope-row:hover { background: var(--secondary); }
    .scope-row input[type="checkbox"] {
      margin-top: 0.1875rem;
      width: 15px;
      height: 15px;
      accent-color: var(--primary);
      cursor: pointer;
      flex-shrink: 0;
    }
    .scope-row input[type="checkbox"]:focus-visible {
      outline: 2px solid var(--ring);
      outline-offset: 2px;
      border-radius: 2px;
    }
    .scope-row label {
      flex: 1;
      cursor: pointer;
      line-height: 1.45;
    }
    .scope-name-row {
      display: flex;
      align-items: center;
      gap: 0.5rem;
      flex-wrap: wrap;
    }
    .scope-name {
      font-size: 0.8125rem;
      font-weight: 500;
      color: var(--fg);
    }
    .scope-desc {
      display: block;
      margin-top: 0.1875rem;
      font-size: 0.75rem;
      color: var(--fg-muted);
      line-height: 1.5;
    }
    .scope-tag {
      font-size: 0.625rem;
      font-weight: 500;
      text-transform: uppercase;
      letter-spacing: 0.06em;
      padding: 0.0625rem 0.375rem;
      border-radius: 4px;
      background: hsl(38 60% 92%);
      color: hsl(28 65% 30%);
      border: 1px solid hsl(38 45% 78%);
    }
    .warn {
      display: flex;
      gap: 0.625rem;
      font-size: 0.75rem;
      color: var(--warning-fg);
      background: var(--warning-bg);
      border: 1px solid var(--warning-border);
      border-radius: 8px;
      padding: 0.75rem 0.875rem;
      margin: 1.5rem 0 0;
      line-height: 1.55;
    }
    .warn-body {
      display: flex;
      flex-direction: column;
      gap: 0.5rem;
      min-width: 0;
    }
    .warn-levels {
      list-style: none;
      display: flex;
      flex-direction: column;
      gap: 0.25rem;
    }
    .warn-levels strong { font-weight: 600; }
    .warn-choice {
      display: flex;
      gap: 0.5rem;
      align-items: flex-start;
    }
    .warn-choice input[type="checkbox"] {
      margin-top: 0.1875rem;
      width: 15px;
      height: 15px;
      accent-color: var(--primary);
      cursor: pointer;
      flex-shrink: 0;
    }
    .warn-choice input[type="checkbox"]:focus-visible {
      outline: 2px solid var(--ring);
      outline-offset: 2px;
      border-radius: 2px;
    }
    .warn-choice label { cursor: pointer; }
    .warn-sod { font-weight: 500; }
    .warn-sod[hidden] { display: none; }
    .warn-icon {
      flex-shrink: 0;
      width: 14px;
      height: 14px;
      margin-top: 0.125rem;
      color: var(--warning);
    }
    .actions {
      display: flex;
      gap: 0.5rem;
      margin-top: 1.75rem;
    }
    .actions button {
      flex: 1;
      padding: 0.6875rem 1rem;
      font-family: inherit;
      font-size: 0.8125rem;
      font-weight: 500;
      border-radius: 6px;
      cursor: pointer;
      border: 1px solid;
      transition: background 150ms, border-color 150ms, color 150ms;
    }
    .actions button:focus-visible {
      outline: 2px solid var(--ring);
      outline-offset: 2px;
    }
    .allow {
      background: var(--primary);
      color: hsl(0 0% 100%);
      border-color: var(--primary);
    }
    .allow:hover { background: var(--primary-hover); border-color: var(--primary-hover); }
    .allow:disabled {
      background: var(--fg-faint);
      border-color: var(--fg-faint);
      cursor: not-allowed;
    }
    .companies {
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 0 0.875rem 0.5rem;
      margin-bottom: 1rem;
      background: var(--surface);
    }
    .companies .scopes-header {
      margin-bottom: 0.375rem;
      flex-wrap: wrap;
      gap: 0.5rem;
    }
    .companies .scopes-controls button { white-space: nowrap; }
    .companies-help {
      font-size: 0.75rem;
      color: var(--fg-muted);
      line-height: 1.5;
      padding: 0.25rem 0 0.375rem;
    }
    .company-tag {
      font-size: 0.6875rem;
      color: var(--fg-faint);
      margin-left: 0.375rem;
    }
    .company-row {
      display: flex;
      align-items: center;
      gap: 0.75rem;
      padding: 0.375rem 0.5rem;
      margin: 0 -0.5rem;
      border-radius: 6px;
    }
    .company-row label {
      flex: 1;
      min-width: 0;
      display: flex;
      align-items: baseline;
      font-size: 0.8125rem;
      font-weight: 500;
      color: var(--fg);
    }
    .company-name {
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .company-row .company-tag { flex-shrink: 0; }
    .company-access {
      flex-shrink: 0;
      font-family: inherit;
      font-size: 0.75rem;
      color: var(--fg);
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 0.3125rem 0.5rem;
      cursor: pointer;
    }
    .company-access:hover { border-color: var(--border-strong); }
    .company-access:focus-visible {
      outline: 2px solid var(--ring);
      outline-offset: 2px;
    }
    .deny {
      background: var(--surface);
      color: var(--fg);
      border-color: var(--border-strong);
    }
    .deny:hover { background: var(--secondary); }
    .footer {
      margin-top: 1.25rem;
      font-size: 0.6875rem;
      color: var(--fg-faint);
      text-align: center;
      line-height: 1.5;
    }
    @media (max-width: 480px) {
      body { padding: 1.5rem 1rem 2rem; }
      .card { padding: 1.5rem; border-radius: 10px; }
      h1 { font-size: 1.625rem; }
    }
    @media (prefers-reduced-motion: reduce) {
      *, *::before, *::after { transition: none !important; }
    }
  </style>
</head>
<body>
  <main class="card" role="main">
    <div class="eyebrow">${appName} · MCP</div>
    <h1>Anslut MCP-klient</h1>
    <p class="lede">${ledeHtml}</p>

    <div class="facts">
      ${clientRowsHtml}
      ${accountRowHtml}
    </div>
    ${noCompanyNoteHtml}
    ${roleNoteHtml}

    <form method="POST" action="${escapeHtml(url.pathname + url.search)}" id="consent-form">
      <input type="hidden" name="scope_binding" value="${escapeHtml(scopeBindingValue)}">
      <input type="hidden" name="scope_binding_sig" value="${escapeHtml(scopeBindingSignature)}">
      ${companyPickerHtml}

      ${foldCeiling.size === 0 ? '' : `<details class="scopes-details"${nothingPreChecked ? ' open' : ''}>
        <summary>
          <span class="scopes-title">Behörigheter</span>
          <span class="scopes-summary-hint">${summaryHintHtml}</span>
          <svg class="scopes-chevron" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="M6 4l4 4-4 4" stroke-linecap="round" stroke-linejoin="round"/></svg>
        </summary>
        <div class="scopes-header">
          <span class="scopes-title">Justera</span>
          <div class="scopes-controls">
            <button type="button" id="select-read">Endast läs</button>
            <button type="button" id="select-all">Alla</button>
            <button type="button" id="select-none">Inga</button>
          </div>
        </div>
        <div class="scope-groups">${scopeCheckboxesHtml}</div>
      </details>`}

      <div class="warn">
        <svg class="warn-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true">
          <circle cx="8" cy="8" r="6.5"/>
          <path d="M8 5v3.5" stroke-linecap="round"/>
          <circle cx="8" cy="11" r="0.5" fill="currentColor" stroke="none"/>
        </svg>
        <div class="warn-body">
          <ul class="warn-levels">${levelLinesHtml}</ul>
          ${sodNoteHtml}
          <p class="warn-change">Vill du ändra senare? Behörigheterna går inte att ändra på en befintlig anslutning, så koppla från under Agenter &rsaquo; Koppla en agent och anslut igen.</p>
        </div>
      </div>

      <div class="actions">
        <button type="submit" name="consent" value="deny" class="deny">Neka</button>
        <button type="submit" name="consent" value="allow" class="allow" id="allow-button">Tillåt åtkomst</button>
      </div>
    </form>

    <p class="footer">Du kan när som helst återkalla åtkomsten under Agenter &rsaquo; Koppla en agent.</p>
  </main>

  <script nonce="${cspNonce}">
    (function() {
      var form = document.getElementById('consent-form');
      var boxes = form.querySelectorAll('input[name="scopes"]');
      // The segregation-of-duties sentence shows only while approve is ticked
      // together with a staging scope: the same combination for which the
      // token route records the consent click as the acknowledgement. The
      // server renders it visible (the no-script fallback); the syncSod()
      // call below hides it on load until that combination is ticked.
      var sodNote = document.getElementById('sod-note');
      function syncSod() {
        if (!sodNote) return;
        var approve = false;
        var staging = false;
        boxes.forEach(function(b) {
          if (!b.checked) return;
          if (b.value === 'pending_operations:approve') approve = true;
          if (b.dataset.staging === '1') staging = true;
        });
        sodNote.hidden = !(approve && staging);
      }
      boxes.forEach(function(b) { b.addEventListener('change', syncSod); });
      function setAll(predicate) {
        boxes.forEach(function(b) { b.checked = predicate(b); });
        syncSod();
      }
      syncSod();
      // The shortcut buttons live in the fold, which is absent when approve
      // is the only permission on offer.
      function onClick(id, fn) {
        var button = document.getElementById(id);
        if (button) button.addEventListener('click', fn);
      }
      onClick('select-read', function() {
        setAll(function(b) { return b.dataset.kind === 'read'; });
      });
      onClick('select-all', function() {
        setAll(function() { return true; });
      });
      onClick('select-none', function() {
        setAll(function() { return false; });
      });
      // Company picker (multi-company users only): the server refuses a
      // consent where every company is "Ingen åtkomst", so keep the Allow
      // button in step with the choices. The two shortcut buttons set every
      // row at once.
      var companySelects = form.querySelectorAll('select[name="company_access"]');
      var allowButton = document.getElementById('allow-button');
      if (companySelects.length && allowButton) {
        var syncAllow = function() {
          var any = false;
          companySelects.forEach(function(s) { if (!/:none$/.test(s.value)) any = true; });
          allowButton.disabled = !any;
        };
        var setAllCompanies = function(level) {
          companySelects.forEach(function(s) {
            s.value = s.getAttribute('data-company') + ':' + level;
          });
          syncAllow();
        };
        companySelects.forEach(function(s) { s.addEventListener('change', syncAllow); });
        var allWrite = document.getElementById('companies-all-write');
        if (allWrite) allWrite.addEventListener('click', function() { setAllCompanies('write'); });
        var allRead = document.getElementById('companies-all-read');
        if (allRead) allRead.addEventListener('click', function() { setAllCompanies('read'); });
        syncAllow();
      }
    })();
  </script>
</body>
</html>`

  // script-src bound to the per-request nonce ensures the consent page's
  // inline JS can only be the block we actually emitted. Anything injected
  // by a forged response or persisted XSS would be blocked.
  //
  // form-action must include the redirect_uri origin: the POST handler
  // returns a 303 to the OAuth client's callback (e.g. claude.ai), and CSP
  // form-action re-checks every hop in the redirect chain. With only 'self'
  // the browser would block the post-consent redirect. The origin is safe
  // to whitelist here because resolveRedirectUri() already gated it above.
  //
  // A custom-scheme callback (cursor://...) has the opaque origin "null",
  // which CSP would read as a host literally named "null" and match nothing,
  // so the post-consent 303 would be blocked in Chromium. A scheme-source
  // (cursor:) is the only form CSP offers for such a URI.
  const redirectUrl = new URL(redirectUri)
  // A built-in callback that forwards to another origin (www.cursor.com 308s
  // to cursor.com) needs that origin named too, or the chain stops there.
  const formActionSource = [
    redirectUrl.origin === 'null' ? redirectUrl.protocol : redirectUrl.origin,
    ...builtInOnwardOrigins(redirectUri),
  ].join(' ')
  const csp = [
    "default-src 'none'",
    `script-src 'nonce-${cspNonce}'`,
    "style-src 'unsafe-inline'",
    `form-action 'self' ${formActionSource}`,
    "base-uri 'none'",
    "frame-ancestors 'none'",
  ].join('; ')

  return new Response(html, {
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': csp,
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    },
  })
}

/**
 * POST /api/mcp-oauth/authorize: process consent, issue auth code
 */
export async function POST(request: Request) {
  const url = new URL(request.url)
  const redirectUri = url.searchParams.get('redirect_uri')
  const state = url.searchParams.get('state')
  const codeChallenge = url.searchParams.get('code_challenge') || ''
  const querystringScopeParam = url.searchParams.get('scope')

  if (!redirectUri) {
    return NextResponse.json({ error: 'invalid_request' }, { status: 400 })
  }

  // Check auth
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()

  if (!user) {
    return buildLoginRedirect(request)
  }
  const anonymous = refuseAnonymousConsent(user)
  if (anonymous) return anonymous

  // An AAL1 session must not be able to approve consent (the GET step-up can
  // be bypassed by POSTing the form directly). The redirect lands back on the
  // GET consent page after verification.
  const mfaRedirect = await requireAal2(supabase, user, request)
  if (mfaRedirect) return mfaRedirect

  // Same binding as GET: a DB-registered URI must be the consenting user's own
  // or a colleague's registration (SOC 2 CC6.1).
  const resolution = await resolveRedirectUri(redirectUri, undefined, { consentingUserId: user.id })
  if (!resolution.allowed) {
    // Never a redirect: the URI is not checked.
    if (resolution.unavailable) return unreadRfc6749Response('The redirect_uri', resolution.unavailable)
    return NextResponse.json(
      { error: 'invalid_request', error_description: 'redirect_uri is not allowed' },
      { status: 400 }
    )
  }
  if (resolution.kind === 'partner') {
    const refusal = await refuseForeignPartnerClientId(resolution.slug, url.searchParams.get('client_id'))
    if (refusal) return refusal
  }

  // Parse form body
  const read = await readFormOr400(request, log)
  if (!read.ok) return read.response
  const formData = read.form
  const consent = formData.get('consent')

  if (consent !== 'allow') {
    return errorRedirect(request, redirectUri, state, 'access_denied', 'User denied the request')
  }

  // The company the consent page showed and the user's role in it. Null for
  // an account without a company (issue #1814): consent still goes through
  // uncapped and the token endpoint mints the key unbound. The role caps the
  // grant below and is re-checked at /token against the same company, which
  // travels in the code payload.
  const activeCompanyId = await getActiveCompanyId(supabase, user.id)

  // Company allowlist (multi-company users). The form's `companies` values
  // are never trusted: they are intersected with the live memberships, and
  // the picker order (active first) decides the default. Keeping every
  // company ticked means an unrestricted key (companyIds null) that follows
  // future memberships; a strict subset travels in the code payload. The
  // default company must sit inside the selection, so an unticked active
  // company hands the default to the first ticked one, and the role cap
  // below is computed against that default.
  let companyId = activeCompanyId
  let companyIds: string[] | null = null
  let readOnlyCompanyIds: string[] | null = null
  if (activeCompanyId) {
    let memberships: PickerCompany[]
    try {
      memberships = await listUserCompaniesForPicker(supabase, user.id, { activeCompanyId })
    } catch (err) {
      log.error('consent companies read failed', toError(err))
      return errorRedirect(
        request,
        redirectUri,
        state,
        'server_error',
        'Could not resolve your companies'
      )
    }
    if (memberships.length >= 2) {
      // One `company_access=<id>:<write|read|none>` per company row. A
      // company chosen as read-only makes the key restricted (the level lives
      // on its allowlist row) even when every company is selected.
      const choices = parseCompanyAccessChoices(formData.getAll('company_access'))
      const selection = resolveCompanySelection(
        choices.companyIds,
        memberships,
        activeCompanyId,
        choices.readOnlyCompanyIds,
      )
      if (!selection) {
        return NextResponse.json(
          { error: 'invalid_request', error_description: 'Select at least one company' },
          { status: 400 }
        )
      }
      companyId = selection.defaultCompanyId
      companyIds = selection.companyIds
      readOnlyCompanyIds = selection.readOnlyCompanyIds
    }
  }

  let role: string | null = null
  if (companyId) {
    const lookup = await lookupCompanyRole(supabase, user.id, companyId)
    if (lookup.error) {
      return errorRedirect(
        request,
        redirectUri,
        state,
        'server_error',
        'Could not resolve your role in the company'
      )
    }
    role = lookup.role
  }

  // Verify the scope binding signed at consent display matches what was
  // submitted with the form. This pins the form to the GET that minted it,
  // so an attacker who tricks the user into submitting a crafted form can't
  // change the client's `scope=` querystring midway through the flow
  // (V10.3.1). The granted scopes themselves come from the user's checkbox
  // selection and are bounded server-side by API_KEY_SCOPES.
  const presentedScopeBinding = formData.get('scope_binding')
  const presentedScopeBindingSig = formData.get('scope_binding_sig')
  const presentedScopeStr = typeof presentedScopeBinding === 'string' ? presentedScopeBinding : ''
  const presentedSigStr = typeof presentedScopeBindingSig === 'string' ? presentedScopeBindingSig : ''
  const expectedScopeStr = querystringScopeParam ?? ''
  if (
    presentedScopeStr !== expectedScopeStr ||
    !verifyScopeBinding(presentedScopeStr, presentedSigStr)
  ) {
    return errorRedirect(
      request,
      redirectUri,
      state,
      'invalid_request',
      'Scope binding mismatch: consent token is invalid or has been tampered with'
    )
  }

  // Validate the client's original scope request (rejects an entirely-unknown
  // scope set, V10.2.6). The actual grant comes from the user's checkbox
  // selection below, not from this querystring.
  const parsed = parseRequestedScopes(querystringScopeParam)
  if (parsed.kind === 'invalid_scope') {
    return errorRedirect(request, redirectUri, state, 'invalid_scope', parsed.description)
  }

  // The user selects scopes via checkboxes on the consent page. Three upper
  // bounds apply server-side, regardless of what the form posts:
  //
  //   1. validateScopes drops any value that isn't in API_KEY_SCOPES: guards
  //      against forged values from a tampered POST.
  //   2. The grant must be a subset of the ceiling derived from the client's
  //      original request:
  //        • If the client requested specific scopes, the ceiling = that set
  //          (RFC 6749 §3.3 strict). A client that asked for only read scopes
  //          can never end up with write grants, even if the user tampered
  //          with the form (least-privilege, SOC 2 CC6.3, NIST AC-6).
  //        • If the client passed no scope (or only marker scopes), the
  //          ceiling = ALL_SCOPES. The resource owner has full discretion at
  //          consent time, which RFC 6749 §3.3 permits ("based on … the
  //          resource owner's instructions"). The silent fallback when the
  //          user selects nothing remains DEFAULT_OAUTH_SCOPES (read-only),
  //          preserving GDPR Art. 25(2) data-protection-by-default.
  //   3. The ceiling is capped to the user's role in the selected company: a
  //      viewer cannot hand an agent write scopes the viewer does not hold
  //      themselves, however the form was built.
  const submittedScopes = formData.getAll('scopes').filter((s): s is string => typeof s === 'string')
  const validated = validateScopes(submittedScopes)
  const clientCeiling: ApiKeyScope[] = parsed.scopes ?? [...ALL_SCOPES]
  const roleCapped = companyId ? capScopesForRole(clientCeiling, role) : clientCeiling
  const ceilingSet = new Set<ApiKeyScope>(roleCapped)
  const boundedToClient = (validated ?? []).filter(s => ceilingSet.has(s))
  const grantedScopes: ApiKeyScope[] = boundedToClient.length > 0
    ? boundedToClient
    : [...DEFAULT_OAUTH_SCOPES].filter(s => ceilingSet.has(s))
  if (grantedScopes.length === 0) {
    // Two causes: the role allows none of the requested scopes, or the user
    // ticked nothing on a page with no read default to fall back on (a
    // client that asked for approve alone, which is never pre-ticked).
    return errorRedirect(
      request,
      redirectUri,
      state,
      'invalid_scope',
      roleCapped.length === 0
        ? 'None of the requested scopes are available to your role in this company'
        : 'No permission was ticked on the consent page; tick at least one to allow access'
    )
  }

  // Create auth code with userId (NO API key: that's created at /token after PKCE)
  const code = createAuthCode({
    userId: user.id,
    codeChallenge,
    redirectUri,
    scopes: grantedScopes,
    companyId,
    companyIds,
    readOnlyCompanyIds,
    // The partner client the code is issued to: /token records the key under
    // it and, when it holds a secret, demands it before the exchange.
    ...(resolution.kind === 'partner' ? { partnerClientId: resolution.slug } : {}),
  })

  // Redirect to callback with the code
  const callbackUrl = new URL(redirectUri)
  callbackUrl.searchParams.set('code', code)
  if (state) callbackUrl.searchParams.set('state', state)
  // RFC 9207: issuer identification in the authorization response. Must match
  // the issuer discovery advertises for the host the client connected through.
  callbackUrl.searchParams.set('iss', await resolveDiscoveryBaseUrl(request))

  return toCallback(callbackUrl, redirectUri)
}

/**
 * Render the scope checkbox UI grouped by domain. Only scopes in `ceiling`
 * are surfaced: scopes outside the ceiling are dropped from the consent UI
 * so the user can't tick boxes that the POST handler would refuse anyway.
 * The ceiling is the client's `scope` querystring (or ALL_SCOPES when it
 * passed none) capped to the user's role, matching the server-side
 * enforcement in the POST handler.
 */
function renderScopeCheckboxes(
  preChecked: Set<ApiKeyScope>,
  ceiling: Set<ApiKeyScope>,
): string {
  const renderedInGroups = new Set<ApiKeyScope>()
  const groups: string[] = []

  for (const group of SCOPE_GROUPS) {
    const rows: string[] = []
    for (const scope of group.scopes) {
      if (!ceiling.has(scope)) continue
      rows.push(scopeRow(scope, preChecked.has(scope), scopeKind(scope)))
      renderedInGroups.add(scope)
    }
    if (rows.length > 0) {
      groups.push(
        `<div class="scope-group"><div class="scope-group-title">${escapeHtml(group.label)}</div>${rows.join('')}</div>`
      )
    }
  }

  // Defense in depth: the catalogue test guarantees full group coverage, so
  // this bucket is empty unless a scope ships without a group.
  const remaining = ALL_SCOPES.filter(s => ceiling.has(s) && !renderedInGroups.has(s))
  if (remaining.length > 0) {
    const rows = remaining.map((s) => scopeRow(s, preChecked.has(s), scopeKind(s)))
    groups.push(
      `<div class="scope-group"><div class="scope-group-title">Övriga</div>${rows.join('')}</div>`
    )
  }

  return groups.join('')
}

/**
 * Company picker for a user with two or more companies: one row per company
 * with what the connection may do there. Every row starts at "Läsa och
 * skriva" (one-click consent stays one click, and leaving every row there
 * keeps the key unrestricted); the active company is first and tagged, and
 * so is a company where the user is a viewer (the role caps the connection
 * there whatever is chosen). Each select posts
 * `company_access=<id>:<write|read|none>`. The POST handler parses those
 * values and intersects them with the live memberships, so the ids here are
 * a display convenience, never a trust boundary.
 */
function renderCompanyPicker(companies: PickerCompany[], activeCompanyId: string | null): string {
  const rows = companies
    .map((company, index) => {
      const id = `company-access-${index}`
      const value = escapeHtml(company.company_id)
      const tags = [
        company.company_id === activeCompanyId ? 'aktivt' : null,
        company.role === 'viewer' ? 'du är läsare' : null,
      ].filter((tag): tag is string => tag !== null)
      const tagHtml = tags.length > 0 ? `<span class="company-tag">(${tags.join(', ')})</span>` : ''
      return `
    <div class="company-row">
      <label for="${id}"><span class="company-name">${escapeHtml(company.name)}</span>${tagHtml}</label>
      <select id="${id}" name="company_access" class="company-access" data-company="${value}">
        <option value="${value}:write" selected>Läsa och skriva</option>
        <option value="${value}:read">Bara läsa</option>
        <option value="${value}:none">Ingen åtkomst</option>
      </select>
    </div>`
    })
    .join('')
  return `
      <div class="companies">
        <div class="scopes-header">
          <span class="scopes-title">Företag</span>
          <div class="scopes-controls">
            <button type="button" id="companies-all-write">Alla: läsa och skriva</button>
            <button type="button" id="companies-all-read">Alla: bara läsa</button>
          </div>
        </div>${rows}
        <p class="companies-help">Bara läsa stoppar alla ändringar i företaget, oavsett behörigheterna nedan, och din roll i varje företag gäller alltid. Lämnar du alla på Läsa och skriva följer anslutningen även företag du blir medlem i senare.</p>
      </div>`
}

function scopeInputId(scope: ApiKeyScope): string {
  return `scope-${scope.replace(/[^a-z0-9]/gi, '-')}`
}

function scopeRow(scope: ApiKeyScope, checked: boolean, kind: 'read' | 'write'): string {
  const meta = API_KEY_SCOPES[scope]
  const id = scopeInputId(scope)
  // Marks the scopes that stage agent proposals, so the inline script can show
  // the segregation-of-duties sentence for exactly the combination
  // findStageApproveConflict flags.
  const stagingAttr = STAGING_SCOPES.includes(scope) ? ' data-staging="1"' : ''
  // Labels are formatted "Område: verb" (läs/skriv/hantera/godkänn). Pull the
  // prefix as the display name and only render the verb as a tag for elevated
  // scopes: read-only is the implicit default and doesn't need a tag.
  const [namePart, verbPart] = meta.label.split(': ')
  const displayName = namePart ?? meta.label
  const tagHtml = verbPart && kind === 'write'
    ? `<span class="scope-tag">${escapeHtml(verbPart)}</span>`
    : ''
  return `
    <div class="scope-row ${kind}">
      <input type="checkbox" id="${id}" name="scopes" value="${escapeHtml(scope)}" data-kind="${kind}"${stagingAttr} ${checked ? 'checked' : ''}>
      <label for="${id}">
        <span class="scope-name-row">
          <span class="scope-name">${escapeHtml(displayName)}</span>
          ${tagHtml}
        </span>
        <span class="scope-desc">${escapeHtml(meta.description)}</span>
      </label>
    </div>
  `
}

/**
 * Human-readable identity of the client behind an allowed redirect URI, for
 * the consent page. Built-in patterns are named after the connector that owns
 * the callback host (and marked verified, since only that vendor can receive
 * the code there); DB registrations show the name the registering member
 * typed in settings, tagged with who registered it, never as verified.
 * `shortName` is the subject of the permission lines ("Claude kan läsa ...").
 */
function describeClient(
  resolution: Exclude<RedirectUriResolution, { allowed: false }>,
): { name: string; shortName: string; tag: string; verified: boolean } {
  if (resolution.kind === 'partner') {
    // A partner row is added by a maintainer for the partner's own https
    // host, so only that partner can receive the code there: verified, like
    // a built-in.
    return { name: resolution.name, shortName: resolution.name, tag: 'Verifierad', verified: true }
  }
  if (resolution.kind === 'built_in') {
    switch (resolution.provider) {
      case 'claude':
        return { name: 'Claude (Anthropic)', shortName: 'Claude', tag: 'Verifierad', verified: true }
      case 'chatgpt':
        return { name: 'ChatGPT (OpenAI)', shortName: 'ChatGPT', tag: 'Verifierad', verified: true }
      case 'grok':
        return { name: 'Grok (xAI)', shortName: 'Grok', tag: 'Verifierad', verified: true }
      case 'gemini':
        return { name: 'Gemini (Google)', shortName: 'Gemini', tag: 'Verifierad', verified: true }
      case 'copilot':
        return { name: 'Copilot Studio (Microsoft)', shortName: 'Copilot', tag: 'Verifierad', verified: true }
      case 'cursor':
        return { name: 'Cursor (Anysphere)', shortName: 'Cursor', tag: 'Verifierad', verified: true }
      case 'cursor_deeplink':
        // A custom scheme can be claimed by any local app (RFC 8252 section
        // 8.4), so it carries loopback trust, not vendor trust: same tag as
        // localhost, never marked verified.
        return { name: 'Cursor (Anysphere)', shortName: 'Cursor', tag: 'Din egen dator', verified: false }
      case 'squidler':
        return { name: 'Squidler', shortName: 'Squidler', tag: 'Verifierad', verified: true }
      case 'celemine':
        return { name: 'Celemine', shortName: 'Celemine', tag: 'Verifierad', verified: true }
      case 'flytt_extension':
        return { name: 'Flytta till Accounted', shortName: 'Flytta till Accounted', tag: 'Verifierad', verified: true }
      case 'native_app':
        // Any app on the device can claim a private-use scheme, so it carries
        // the loopback's trust: named by kind, the scheme shown as where the
        // code goes, never marked verified.
        return { name: 'Mobil- eller datorapp', shortName: 'Appen', tag: 'Din egen enhet', verified: false }
      case 'local':
        return { name: 'Lokal utveckling (localhost)', shortName: 'Klienten', tag: 'Din egen dator', verified: false }
    }
  }
  return {
    name: resolution.clientName,
    shortName: resolution.clientName,
    tag: resolution.registeredByConsentingUser ? 'Registrerad av dig' : 'Registrerad av en kollega',
    verified: false,
  }
}

/**
 * The built-in clients that connect to the MCP server, where bookkeeping is staged as proposals. Left out are
 * those whose callback others can receive: Copilot's is shared by every Power Platform connector, also one that
 * calls the REST API, and both of Cursor's end, like localhost, with a program on the person's own computer
 * (lib/auth/oauth-allowlist.ts).
 */
const MCP_PROVIDERS: ReadonlySet<BuiltInProvider> = new Set<BuiltInProvider>([
  'claude', 'chatgpt', 'grok', 'gemini', 'squidler', 'celemine', 'flytt_extension',
])

/**
 * Whether the client is known to write over MCP. Every other client may as
 * well use the REST API with the same key, and nothing in the request tells
 * which.
 */
function worksOverMcp(resolution: Exclude<RedirectUriResolution, { allowed: false }>): boolean {
  return resolution.kind === 'built_in' && MCP_PROVIDERS.has(resolution.provider)
}

/**
 * Every interpolation into the consent-page template goes through this,
 * including the form's own action attribute (url.pathname + url.search).
 *
 * On that one: only redirect_uri/client_id/scope are validated upstream, so any
 * extra query parameter a caller appends is reflected into the attribute.
 * CodeQL reports it as js/reflected-xss. It was not a live exploit, because
 * WHATWG URL parsing already percent-encodes " < > in the query component and
 * an injected tag therefore arrives inert. It is escaped anyway for two
 * reasons: & is NOT in that encode set, so the unescaped form emitted raw
 * ampersands in an attribute (invalid HTML), and the safety of the page
 * otherwise rests on a parser normalisation invariant that nothing in this file
 * states or tests. Escaping & as &amp; is correct here: the browser decodes it
 * back on submit, so the query string round-trips intact.
 */
function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}
