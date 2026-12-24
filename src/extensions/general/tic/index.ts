import type { Extension } from '@/lib/extensions/types'
import { NextResponse, after } from 'next/server'
import {
  startBankIdAuth,
  pollBankIdSession,
  collectBankIdResult,
  cancelBankIdSession,
  requestEnrichment,
  fetchEnrichmentData,
} from './lib/bankid-client'
import { TICAPIError } from './lib/tic-types'
import {
  BANKID_FLOW_ID_HEADER,
  FLOW_VERIFIED_WINDOW_SECONDS,
  FLOW_WINDOW_SECONDS,
  clearBankIdFlowCookies,
  isBankIdFlowMode,
  readBankIdFlow,
  setBankIdFlowCookies,
} from './lib/bankid-flow-cookie'
import { lookupCompanyByOrgNumber, lookupCompanyOutcome, orgNumberForLog, searchCompaniesForLookup } from './lib/lookup'
import { buildCompanyProfile } from './lib/profile'
import { fetchOwnershipTreeOutcome } from './lib/ownership-tree'
import { fetchRegisterFactsOutcome } from './lib/register-facts'
import { toTicCallPurpose } from '@/lib/tic-budget/budget'
import { COMPANY_SEARCH_MIN_CHARS, LOOKUP_COMPANY_SERVICE } from '@/lib/company-lookup/types'
import { OWNERSHIP_TREE_SERVICE, type OwnershipTreeRequest } from '@/lib/commitments/ownership-tree'
import { REGISTER_FACTS_SERVICE } from '@/lib/company-lookup/register-facts'
import type { EnrichmentCompanyRole, RegistryHint } from '@/lib/company-lookup/types'
import { createScbClient } from '@/lib/parties/scb/client'
import { isScbConfigured, scbConfigFromEnv } from '@/lib/parties/scb/config'
import { isLegalPersonOrgNumber } from '@/lib/invariants/org-number'
import { displayNameFromRegistry } from '@/lib/parties/registry-name'
import { registrySummary } from '@/lib/parties/registry-summary'
import { offerableSearchHits, ownCompanyRoles, ownPersonalNumberHash } from '@/lib/company-lookup/own-firm'
import { isUnadoptedPendingAccount, revokePendingIdentity } from '@/lib/auth/pending-bankid'
import { sendBankIdSignupConfirmation } from './lib/bankid-confirmation-mail'
import { hashPersonalNumber, encryptPersonalNumberForStorage } from '@/lib/auth/bankid'
import { generateAuthPassword } from '@/lib/auth/generated-password'
import { openBankIdResult, sealBankIdResult } from './lib/bankid-flow-result'
import { bankIdSigningServices } from './lib/bankid-signing'
import { bankIdIdentificationServices } from './lib/bankid-identification'
import type { BankIdFlowResult, BankIdFlowState } from './lib/bankid-flow-cookie'
import type { BankIdUser, CompanyRole } from './lib/bankid-types'
import {
  evaluateBrandSignupGate,
  readInviteTokenFromCookieHeader,
} from '@/lib/auth/brand-signup-gate'
import { requireAuth } from '@/lib/auth/require-auth'
import { createServiceClient } from '@/lib/supabase/server'
import { recordSignupAcceptances } from '@/lib/legal/acceptance'
import { createLogger } from '@/lib/logger'
import { sleep } from '@/lib/utils'
import type { SupabaseClient, User } from '@supabase/supabase-js'
import crypto from 'crypto'

const log = createLogger('tic/bankid')

const SIGNUP_FAILED = { error: 'internal_error', message: 'Kunde inte skapa kontot. Försök igen.' }

/** Host the browser is on, as the proxy forwarded it. '' when unknown. */
function forwardedHost(request: Request): string {
  return request.headers.get('x-forwarded-host') ?? request.headers.get('host') ?? ''
}

/**
 * What a login refused for an unconfirmed address says about the re-sent
 * confirmation mail: only what is known. `unknown` is a send whose outcome
 * the email service cannot tell, so the mail may have gone out.
 */
const PENDING_LOGIN_MESSAGES = {
  sent: 'Bekräfta din e-postadress först. Vi har skickat ett nytt bekräftelsemail till adressen du angav när kontot skapades.',
  unknown:
    'Bekräfta din e-postadress först. Ett nytt bekräftelsemail kan ha skickats till adressen du angav när kontot skapades. Titta i din inkorg innan du försöker igen.',
  not_sent: 'Bekräfta din e-postadress först. Vi kunde inte skicka ett nytt bekräftelsemail just nu. Försök igen om en stund.',
} as const

/**
 * Login attempt by a BankID identity whose address was never proven
 * (`email_verified_at IS NULL`, see lib/auth/pending-bankid.ts). Never mints a
 * session. Two outcomes:
 *
 *  - The account is no longer the unconfirmed shell the signup made (its
 *    address was confirmed, a password set or Google signed in with): the
 *    pending link is revoked so it can never be promoted, and the BankID
 *    holder is told there is no account, which for them is now true.
 *  - Otherwise the confirmation mail is re-sent (best effort; every attempt
 *    costs a BankID identification, which bounds the volume) and the caller
 *    is asked to confirm first. The message surfaces in the login page, so Swedish,
 *    and says only what is known of the re-sent mail (PENDING_LOGIN_MESSAGES).
 */
async function refusePendingLogin(
  supabase: SupabaseClient,
  userId: string,
  user: User | null | undefined,
  names: { givenName?: string; surname?: string },
  request: Request,
): Promise<NextResponse> {
  if (!user || !isUnadoptedPendingAccount(user)) {
    if (user) {
      log.warn('pending bankid identity revoked at login: account adopted in another way', {
        userId,
      })
    }
    await revokePendingIdentity(supabase, userId, user?.app_metadata)
    return NextResponse.json({ error: 'no_account', ...names }, { status: 404 })
  }

  let mail: keyof typeof PENDING_LOGIN_MESSAGES = 'not_sent'
  if (user.email) {
    // /auth/callback only looks for a pending identity when the flag is set;
    // heal a missing one so the re-sent mail can actually promote it.
    if (user.app_metadata?.bankid_pending !== true) {
      await supabase.auth.admin.updateUserById(userId, {
        app_metadata: { ...(user.app_metadata ?? {}), bankid_pending: true },
      })
    }
    const sent = await sendBankIdSignupConfirmation({
      supabase,
      userId,
      email: user.email,
      host: forwardedHost(request),
    })
    if (!sent.ok) {
      log.warn('could not re-send bankid confirmation mail', { userId, step: sent.step })
    }
    mail = sent.ok ? 'sent' : sent.outcomeUnknown ? 'unknown' : 'not_sent'
  }

  return NextResponse.json(
    { error: 'email_unconfirmed', message: PENDING_LOGIN_MESSAGES[mail] },
    { status: 403 }
  )
}

/**
 * The same BankID signs up again while an earlier signup is still pending
 * (typo'd address, lost mail). Clear the stale link so this attempt can start
 * over with the address typed now. The stale account is deleted outright only
 * while it is still the unconfirmed shell the signup made (bankid_identities
 * cascades); if somebody else has adopted it in the meantime, only the BankID
 * link is removed and their account is left alone. False = could not clear.
 */
async function clearStalePendingSignup(supabase: SupabaseClient, userId: string): Promise<boolean> {
  const { data } = await supabase.auth.admin.getUserById(userId)
  const user = data?.user

  if (user && isUnadoptedPendingAccount(user)) {
    const { error } = await supabase.auth.admin.deleteUser(userId)
    if (error) {
      log.error('could not delete stale pending bankid signup', { userId, message: error.message })
      return false
    }
    log.info('stale pending bankid signup deleted for re-signup', { userId })
    return true
  }

  if (user) {
    log.warn('pending bankid identity revoked at re-signup: account adopted by another credential', {
      userId,
    })
  }
  return revokePendingIdentity(supabase, userId, user?.app_metadata)
}

/**
 * Claim a BankID session, atomically and exactly once.
 *
 * The flow lives in a cookie now, so every tab of the browser shares one
 * session and two of them can observe `status: complete` in the same poll tick.
 * Both would call generateLink(), and the second magic link invalidates the
 * first, so the tab the user is actually looking at may be the one that fails.
 * Expiring the cookie on the way out does not prevent it: a Set-Cookie only
 * applies once a response reaches the browser, and two requests that already
 * carried the cookie both pass. The primary key is the only genuinely atomic
 * thing available (serverless has no shared memory), so the loser of the race
 * gets 23505 and stops before minting anything.
 *
 * Returns false when the session was already spent.
 */
async function consumeBankIdSession(
  supabase: SupabaseClient,
  sessionId: string
): Promise<boolean> {
  const { error } = await supabase
    .from('bankid_consumed_sessions')
    .insert({ session_id: sessionId })

  if (!error) return true
  // 23505 unique_violation: another request got here first.
  if (error.code === '23505') return false

  // Anything else (table missing, connection lost) must fail closed: minting a
  // second magic link is worse than making the user authenticate again.
  log.error('could not claim bankid session; refusing to complete', {
    code: error.code,
    message: error.message,
  })
  return false
}

/**
 * Request SPAR + CompanyRoles enrichment for a completed BankID session and
 * cache the CompanyRoles slice in `bankid_enrichment` for the
 * /select-company picker.
 *
 * Stored in `bankid_enrichment` (user-keyed) rather than `extension_data`
 * because enrichment runs before the user has a company; `extension_data`
 * has been company-scoped (NOT NULL company_id) since the multi-tenant
 * refactor.
 *
 * SPAR (personnummer, address, name, birth date) is requested so TIC will
 * complete the enrichment, but is NOT persisted: personnummer is already
 * hashed + encrypted in `bankid_identities`, names live there too, and no UI
 * consumes the address. If/when address pre-fill is built, encrypt the
 * relevant fields the same way `encryptPersonalNumber` does for pnr.
 *
 * CompanyRoles is not free of national-ID data either: for an enskild
 * näringsidkare, `companyRegistrationNumber` starts with the owner's 12-digit
 * personnummer, because a sole trader's organisationsnummer is the
 * personnummer. Only the person's OWN sole-trader firm is kept
 * (ownCompanyRoles against the BankID `personalNumber`): a role in another
 * person's firm (a prokura, say) carries that person's personnummer, and the
 * picker must never offer a firm that is provably someone else's (crm#1456).
 * The row is the signed-in user's own personal data, readable only by them
 * (RLS), and `erase_user_personal_data` deletes it when the account is
 * deleted.
 *
 * Non-blocking: any failure is logged and swallowed: BankID auth must still
 * succeed even if enrichment is down.
 */
/**
 * The identification a flow completed with.
 *
 * Opened from the cookie when /poll sealed it there. Otherwise fetched from
 * TIC's collect endpoint: a cookie minted before the seal existed, or a flow
 * whose completing poll response never reached the browser. Null when
 * neither has it, and the caller refuses: TIC hands a completed result out at
 * most twice, so there is nothing left to retry (#2471).
 */
/**
 * Seal for the cookie, or undefined when sealing is impossible: no user on
 * the poll answer, or no BANKID_ENCRYPTION_KEY in this deployment (login never
 * needed the key before this seal existed; signing has its own fallbacks).
 * Undefined means the routes behave as they did before the seal: one collect
 * against TIC, which still works on every path that spends two fetches.
 */
function sealIfPossible(user: BankIdUser | undefined): BankIdFlowResult | undefined {
  if (!user?.personalNumber) return undefined
  try {
    return sealBankIdResult(user)
  } catch (error) {
    log.warn('poll: could not seal the identification, falling back to collect', {
      message: error instanceof Error ? error.message : String(error),
    })
    return undefined
  }
}

async function completedUserFor(
  flow: BankIdFlowState,
  route: 'complete' | 'link',
): Promise<BankIdUser | null> {
  const sealed = openBankIdResult(flow)
  if (sealed) return sealed

  const session = await collectBankIdResult(flow.sessionId)
  if (session.status === 'complete' && session.user) return session.user

  log.warn(`${route} refused: no completed identification`, {
    reason: 'not_complete',
    ticStatus: session.status,
    session: flow.sessionId.slice(0, 8),
  })
  return null
}

/**
 * One call of the roles read, made once more when TIC gave no answer (a
 * timeout, a dropped connection, a 429 or a 5xx). Each call on its own, never
 * the whole read again: TIC enriches a session once and hands the data out
 * once, so a call it has answered cannot be repeated.
 */
async function askTicTwice<T>(step: 'request' | 'data', call: () => Promise<T>): Promise<T> {
  try {
    return await call()
  } catch (error) {
    const { statusCode, code }: Partial<TICAPIError> = error instanceof TICAPIError ? error : {}
    if (statusCode && statusCode < 500 && statusCode !== 429) throw error
    log.info('enrichment call unanswered, asked once more', { step, statusCode, code })
    await sleep(2_000)
    return call()
  }
}

/** A role as it is stored: the fields the app knows of one (EnrichmentCompanyRole), none of the others TIC sends. */
function roleToStore(role: CompanyRole): EnrichmentCompanyRole {
  return {
    companyId: role.companyId,
    companyRegistrationNumber: role.companyRegistrationNumber,
    legalName: role.legalName,
    legalEntityType: role.legalEntityType,
    positionTypes: role.positionTypes,
    positionDescriptions: role.positionDescriptions,
    positionStart: role.positionStart,
    positionEnd: role.positionEnd,
    companyStatus: role.companyStatus,
    signatureDescription: role.signatureDescription,
  }
}

/** How long the answer to a BankID identification waits for the company roles. */
const ROLES_WAIT_MS = 3_000

/**
 * Read the company roles beside the answer to a BankID identification. The
 * answer waits ROLES_WAIT_MS at most, so that the page it opens mostly finds
 * them stored, and a slower read runs on after it. Never throws: a sign-in or
 * a link stands whatever TIC does.
 */
async function refreshCompanyRoles(...read: Parameters<typeof fetchAndStoreEnrichment>): Promise<void> {
  const reading = fetchAndStoreEnrichment(...read)
  try {
    // Keeps the instance alive until the read has ended.
    after(() => reading)
  } catch {
    // Outside a request (unit tests, scripts): the read runs on by itself.
  }
  await Promise.race([reading, sleep(ROLES_WAIT_MS)])
}

async function fetchAndStoreEnrichment(
  sessionId: string,
  userId: string,
  personalNumber: string,
  supabase: SupabaseClient,
): Promise<void> {
  try {
    // Both 'SPAR' and 'CompanyRoles' are enabled on our TIC tenant as of
    // 2026-05-06 (TIC ticket re. enrichment). Verify with:
    //   curl -H "X-Api-Key: $KEY" https://id.tic.io/api/v1/enrichment/types
    //
    // If a requested type is disabled on the tenant, TIC rejects the WHOLE
    // enrichment with body field `error: 'Session not completed'` (HTTP 200,
    // not a real HTTP error). The message is misleading: it does NOT mean
    // the BankID session is incomplete. The hint mapping below catches it.
    const enrichment = await askTicTwice('request', () => requestEnrichment(sessionId, ['SPAR', 'CompanyRoles']))
    log.info('enrichment request returned', {
      status: enrichment.status,
      requestedTypes: enrichment.requestedTypes,
      completedTypes: enrichment.completedTypes,
      hasSecureUrl: !!enrichment.secureUrl,
    })

    // Case-insensitive status comparison: TIC has been observed returning
    // lowercase values ('completed', 'failed') in addition to the docs' canonical
    // capitalized form. Accept both fully and partially completed runs.
    const statusLower = String(enrichment.status ?? '').toLowerCase()
    const isCompleted = statusLower === 'completed' || statusLower === 'partiallycompleted'
    // Partially completed without the roles: TIC could not read them, which is
    // not the same as the person having none, so what is stored stays.
    const rolesFailed = statusLower === 'partiallycompleted' && !enrichment.completedTypes?.includes('CompanyRoles')
    const usable = isCompleted && !rolesFailed && enrichment.secureUrl
    if (!usable) {
      // Log the full response shape (sans secureUrl, time-limited token)
      // so we can diagnose why a real-user enrichment comes back non-usable.
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      const { secureUrl: _omit, ...responseDiagnostic } = enrichment

      // Interpret common failure shapes into actionable hints so developers
      // don't have to re-trace this every time. TIC returns these as body
      // fields with HTTP 200, not as errors: see TIC_AUTH.md §enrichment.
      const errField = (enrichment as { error?: string }).error ?? ''
      let hint: string | undefined
      if (errField === 'Session not completed') {
        // Two distinct causes produce this identical error:
        //   1. We requested a type not enabled on the tenant (most common,
        //      verify via GET /api/v1/enrichment/types)
        //   2. The BankID session genuinely never went through the
        //      consent-to-enrich dialog
        hint = 'Likely cause: a requested enrichment type is not enabled on the TIC tenant. Run `curl -H "X-Api-Key: $KEY" https://id.tic.io/api/v1/enrichment/types` to verify which types have `enabled: true` and adjust the requestEnrichment call to match.'
      } else if (errField.toLowerCase().includes('not enabled')) {
        hint = 'Enrichment explicitly disabled on TIC tenant: contact support@tic.io.'
      } else if (errField.toLowerCase().includes('too old')) {
        hint = '>30 min between auth completion and enrichment call: check for slow server-side work between /bankid/complete and fetchAndStoreEnrichment.'
      }

      log.warn('enrichment not usable', { ...responseDiagnostic, hint })
      return
    }

    const enrichmentData = await askTicTwice('data', () => fetchEnrichmentData(enrichment.secureUrl))

    // Log a PII-free snapshot so we can debug the role filter in production.
    // Raw personnummer / names / address values are deliberately omitted:
    // only flat booleans and counts.
    const firstRole = enrichmentData.companyRoles?.[0]
    const spar = enrichmentData.spar
    log.info('enrichment data shape', {
      companyCount: enrichmentData.companyRoles?.length ?? 0,
      firstRoleStatuses: firstRole
        ? {
            companyStatus: firstRole.companyStatus,
            positionEndIsNull: firstRole.positionEnd === null,
            positionTypes: firstRole.positionTypes,
            legalEntityType: firstRole.legalEntityType,
          }
        : null,
      hasSpar: !!spar,
      sparHasAddress: !!spar?.Folkbokforingsadress_SvenskAdress_Utdelningsadress1,
      sparHasProtection: !!(spar?.Skydd_Sekretessmarkering || spar?.Skydd_SkyddadFolkbokforing),
    })

    // Persist only what consumers actually read. See block comment on
    // fetchAndStoreEnrichment for why SPAR + personnummer + name are excluded,
    // and why another person's sole-trader firm is dropped.
    const roles = enrichmentData.companyRoles ?? []
    const companyRoles = ownCompanyRoles(roles, personalNumber).map(roleToStore)
    if (companyRoles.length < roles.length) {
      log.info('enrichment dropped sole-trader roles that are not the user\'s own firm', {
        dropped: roles.length - companyRoles.length,
      })
    }

    // The read can end after the request that started it, when this BankID
    // may no longer be the account's: unlinked, or another one linked. Roles
    // read for one identity never count for another
    // (lib/company-lookup/signatory.ts), so then they are not stored.
    const { data: identity, error: identityError } = await supabase
      .from('bankid_identities')
      .select('user_id')
      .eq('user_id', userId)
      .eq('personal_number_hash', hashPersonalNumber(personalNumber))
      .maybeSingle()
    if (!identity) {
      log.warn('enrichment dropped: could not see that the BankID is still the account\'s own', {
        code: identityError?.code,
      })
      return
    }

    const { error: upsertError } = await supabase
      .from('bankid_enrichment')
      .upsert({
        user_id: userId,
        company_roles: companyRoles,
        enriched_at_utc: enrichmentData.enrichedAtUtc ?? null,
      }, { onConflict: 'user_id' })

    if (upsertError) {
      log.warn('enrichment upsert failed (non-blocking)', {
        message: upsertError.message,
        code: upsertError.code,
        details: upsertError.details,
        hint: upsertError.hint,
      })
    } else {
      log.info('enrichment persisted to bankid_enrichment', {
        roleCount: companyRoles.length,
      })
    }
  } catch (enrichError) {
    log.warn('enrichment failed (non-blocking)', enrichError)
  }
}

// Server-side per-IP rate limit for /bankid/start (each call = billable TIC session)
const bankIdStartCooldowns = new Map<string, number>()
const BANKID_START_COOLDOWN_MS = 5_000

/**
 * Translate any error from the TIC pipeline into a structured HTTP response.
 *
 * Status mapping:
 *   - NOT_CONFIGURED       → 503 (proxy URL missing)
 *   - RATE_LIMIT_EXCEEDED  → 429 (TIC quota hit)
 *   - TIMEOUT              → 504 (TIC took longer than 15s)
 *   - upstream 4xx         → 400 (TIC rejected the input: typically a malformed org number)
 *   - upstream 5xx         → 502 (TIC outage)
 *   - other / unknown      → 500
 *
 * Always logs what was asked so we can correlate failures with input in Vercel
 * logs: a lookup's org number as orgNumberForLog gives it, a search's name.
 */
function handleTicError(
  error: unknown,
  log: { error: (msg: string, meta?: unknown) => void } | Console,
  route: 'lookup' | 'search',
  orgNumber: string,
  fallbackMessage: string
): Response {
  if (error instanceof TICAPIError) {
    const meta = {
      route,
      orgNumber,
      message: error.message,
      statusCode: error.statusCode,
      code: error.code,
    }

    if (error.code === 'NOT_CONFIGURED') {
      log.error(`[tic] ${route}: not configured`, meta)
      return NextResponse.json({ error: 'TIC is not configured' }, { status: 503 })
    }

    if (error.code === 'RATE_LIMIT_EXCEEDED') {
      log.error(`[tic] ${route}: rate limit exceeded`, meta)
      return NextResponse.json({ error: 'Rate limit exceeded, try again later' }, { status: 429 })
    }

    if (error.code === 'TIMEOUT') {
      log.error(`[tic] ${route}: upstream timeout`, meta)
      return NextResponse.json(
        { error: 'TIC service did not respond in time' },
        { status: 504 }
      )
    }

    // Upstream returned a non-OK status we surfaced as a TICAPIError
    if (typeof error.statusCode === 'number') {
      if (error.statusCode >= 400 && error.statusCode < 500) {
        log.error(`[tic] ${route}: upstream rejected request`, meta)
        return NextResponse.json(
          { error: 'Invalid request to TIC (upstream rejected)' },
          { status: 400 }
        )
      }
      if (error.statusCode >= 500) {
        log.error(`[tic] ${route}: upstream error`, meta)
        return NextResponse.json(
          { error: 'TIC service is temporarily unavailable' },
          { status: 502 }
        )
      }
    }

    // Network/DNS/parse failure surfaced as a TICAPIError without code or statusCode
    log.error(`[tic] ${route}: upstream failure`, meta)
    return NextResponse.json(
      { error: 'TIC service is temporarily unavailable' },
      { status: 502 }
    )
  }

  log.error(`[tic] ${route}: unexpected error`, {
    route,
    orgNumber,
    error: error instanceof Error ? { name: error.name, message: error.message, stack: error.stack } : String(error),
  })
  return NextResponse.json({ error: fallbackMessage }, { status: 500 })
}

/**
 * SCB's answer for an org number TIC did not know, as a RegistryHint: null
 * when SCB is not configured here, the number is a personnummer (SCB only
 * lists juridiska personer), SCB has no row, or the call failed. A failure
 * is logged and never surfaced: the miss stands either way.
 */
async function registryHintFromScb(
  orgNumber: string,
  log: { warn: (msg: string, meta?: unknown) => void } | Console,
): Promise<RegistryHint | null> {
  if (!isScbConfigured() || !isLegalPersonOrgNumber(orgNumber)) return null
  try {
    const lookup = await createScbClient(scbConfigFromEnv()).lookupByOrgNumber(orgNumber)
    if (!lookup.found) return null
    const registry = registrySummary(
      lookup.facts.map((f) => ({ ...f, source: 'registry_scb' as const, fetchedAt: lookup.fetchedAt })),
    )
    if (!registry?.legal_name) return null
    const address = registry.contact.address
    return {
      source: 'scb',
      companyName: displayNameFromRegistry(registry.legal_name),
      legalEntityType: registry.legal_form,
      address: address ? { street: address.street, postalCode: address.postal_code, city: address.city } : null,
      registration: { fTax: registry.registrations.f_tax, vat: registry.registrations.vat },
    }
  } catch (error) {
    log.warn('scb fallback after tic miss failed', {
      orgNumber,
      message: error instanceof Error ? error.message : String(error),
    })
    return null
  }
}

/**
 * The org number /lookup and /profile were asked about, from the JSON body
 * (`{ org_number }`), or null when it is missing. Never a query parameter: a
 * sole trader's org number is the owner's personnummer, and a URL is copied
 * into request logs and error telemetry.
 */
async function orgNumberFromBody(request: Request): Promise<string | null> {
  try {
    const body = (await request.json()) as { org_number?: unknown } | null
    const value = body && typeof body === 'object' ? body.org_number : null
    return typeof value === 'string' && value.trim() !== '' ? value : null
  } catch {
    // Not JSON: no org number, which the routes answer as a missing one.
    return null
  }
}

export const ticExtension: Extension = {
  id: 'tic',
  name: 'Bolagsuppgifter',
  version: '1.0.0',
  sector: 'general',

  // Core-callable services, resolved via the extension registry (core never
  // imports extension code). The company snapshot
  // (lib/agent/composer/tic-fetch) reads the company profile here. The BankID
  // signing ceremony (lib/signing/bankid-provider) starts and polls sign
  // sessions here. The organisationsnummer lookup the v1 API serves
  // (lib/company-lookup/registry-lookup.ts) asks here. The group map's
  // ownership tree (lib/commitments/ownership-tree.ts) asks here.
  services: {
    // opts.purpose: what the Lens calls are charged to (lib/tic-budget).
    fetchCompanyProfile: (orgNumber: string, opts?: { purpose?: unknown }) =>
      buildCompanyProfile(orgNumber, console, {
        purpose: opts?.purpose === undefined ? undefined : toTicCallPurpose(opts.purpose),
      }),
    [LOOKUP_COMPANY_SERVICE]: (orgNumber: string, charge?: { purpose?: unknown; subject?: unknown }) =>
      lookupCompanyOutcome(orgNumber, charge),
    // The group map's public ownership tree (lib/commitments/ownership-tree.ts).
    [OWNERSHIP_TREE_SERVICE]: (request: OwnershipTreeRequest, charge?: { purpose?: unknown; subject?: unknown }) =>
      fetchOwnershipTreeOutcome(request, charge),
    // A byrå's register check of a client for its kundkännedom (lib/clients/register-check.ts).
    [REGISTER_FACTS_SERVICE]: (orgNumber: string, charge?: { purpose?: unknown }) =>
      fetchRegisterFactsOutcome(orgNumber, charge),
    ...bankIdSigningServices,
    // A BankID identification without an account, with the person's register
    // roles (lib/auth/bankid-identification.ts): the client connect link.
    ...bankIdIdentificationServices,
  },

  apiRoutes: [
    {
      // A read sent as POST so the org number rides in the body
      // (orgNumberFromBody); its one caller is fetchCompanyLookup.
      method: 'POST',
      path: '/lookup',
      // Used during onboarding (the journey's orgnr step): user is
      // authenticated but does not yet have a company. Must not require a
      // company context.
      skipCompanyContext: true,
      handler: async (request: Request) => {
        const log = console
        const orgNumber = await orgNumberFromBody(request)

        if (!orgNumber) {
          return NextResponse.json(
            { error: 'org_number is required in the request body' },
            { status: 400 }
          )
        }

        const cleanedOrgNumber = orgNumber.replace(/[\s-]/g, '')

        try {
          // Single Lens call: the search-public document already includes
          // sniCodes, bankAccounts, emailAddresses, phoneNumbers, and the
          // registration flags at the top level: we used to fan out to
          // five dedicated endpoints for the same data (6 calls total) and
          // the 3 000/mo TIC budget couldn't sustain it. This endpoint now
          // costs ~1 call. Fiscal-year MM-DD is derived from
          // mostRecentFinancialSummary.periodStart/periodEnd when present;
          // newly-registered companies without a financial summary return
          // fiscalYear: null and the client-side first-year derivation
          // takes over (see deriveFirstYearDefaults).
          const result = await lookupCompanyByOrgNumber(orgNumber, { purpose: 'onboarding_lookup' })

          if (!result) {
            // Bolagsverket does not list ideella föreningar (Skatteverket
            // issues their org numbers), so a miss here is normal for them.
            // SCB's företagsregister does list them: on a hit the miss
            // carries a registry hint so the journey can settle the form
            // and the name instead of showing "not found" and a picker.
            const registry = await registryHintFromScb(cleanedOrgNumber, log)
            return NextResponse.json(
              registry ? { error: 'Company not found', registry } : { error: 'Company not found' },
              { status: 404 }
            )
          }

          return NextResponse.json({ data: result })
        } catch (error) {
          return handleTicError(error, log, 'lookup', orgNumberForLog(orgNumber), 'Failed to look up company')
        }
      },
    },
    // ── BankID Authentication ──────────────────────────────────────
    // Routes for BankID login/signup via TIC Identity API.
    // skipAuth: true on auth routes (user has no Supabase session yet).

    {
      method: 'POST',
      path: '/bankid/start',
      skipAuth: true,
      handler: async (request: Request) => {
        try {
          const ip = request.headers.get('x-forwarded-for')?.split(',')[0]?.trim()
            || request.headers.get('x-real-ip')
            || '127.0.0.1'

          // The flow a session is opened for is fixed here and read back at
          // /complete, so a 'link' session can never be finished as a 'login'.
          // Validated before the rate limit: a malformed request starts no
          // billable session, so it should not spend the caller's cooldown and
          // lock them out of the retry that would have worked.
          const body = await request.json().catch(() => ({}))
          const mode = body?.mode
          if (!isBankIdFlowMode(mode)) {
            return NextResponse.json({ error: 'mode is required' }, { status: 400 })
          }

          // A link flow is owned by the user who opened it. /bankid/link binds
          // the personnummer to whoever is authenticated when it runs, so an
          // unowned link flow left behind in a shared browser would let the
          // next person to sign in pick it up and bind the FIRST person's
          // identity to their own account. Login and signup have no user yet
          // and stay anonymous.
          let userId: string | undefined
          if (mode === 'link') {
            const auth = await requireAuth()
            if (auth.error) return auth.error
            userId = auth.user.id
          }

          // Per-IP rate limit (each start = billable TIC session)
          const now = Date.now()
          const lastStart = bankIdStartCooldowns.get(ip) ?? 0
          if (now - lastStart < BANKID_START_COOLDOWN_MS) {
            return NextResponse.json({ error: 'Too many requests' }, { status: 429 })
          }
          bankIdStartCooldowns.set(ip, now)

          // Prevent map from growing unbounded
          if (bankIdStartCooldowns.size > 10_000) {
            const cutoff = now - BANKID_START_COOLDOWN_MS
            for (const [k, v] of bankIdStartCooldowns) {
              if (v < cutoff) bankIdStartCooldowns.delete(k)
            }
          }

          const userAgent = request.headers.get('user-agent') || undefined
          const session = await startBankIdAuth(ip, userAgent)
          const flowId = crypto.randomUUID()

          // sessionId is deliberately NOT in the response. It is a bearer
          // credential for the holder's personnummer and for a Supabase
          // session; it goes into the signed HttpOnly cookie instead, and the
          // client drives the flow without ever seeing it.
          const response = NextResponse.json({
            data: {
              flowId,
              autoStartToken: session.autoStartToken,
              qrStartToken: session.qrStartToken,
              qrStartSecret: session.qrStartSecret,
            },
          })
          await setBankIdFlowCookies(response, {
            version: 1,
            sessionId: session.sessionId,
            flowId,
            mode,
            userId,
            startedAt: Date.now(),
            expiresAt: Date.now() + FLOW_WINDOW_SECONDS * 1000,
          })
          return response
        } catch (error) {
          if (error instanceof TICAPIError) {
            if (error.code === 'NOT_CONFIGURED') {
              return NextResponse.json({ error: 'not_configured', message: 'BankID is not configured' }, { status: 503 })
            }
            if (error.code === 'RATE_LIMIT_EXCEEDED') {
              return NextResponse.json({ error: 'rate_limit', message: 'Rate limit exceeded' }, { status: 429 })
            }
            if (error.code === 'TIMEOUT') {
              log.error('start timed out: TIC Identity API unreachable', { statusCode: error.statusCode })
              return NextResponse.json({ error: 'service_unavailable', message: 'BankID service is not responding' }, { status: 503 })
            }
            // TIC API returned an error (e.g. 5xx)
            log.error('start failed: TIC API error', { statusCode: error.statusCode, code: error.code, message: error.message })
            return NextResponse.json({ error: 'service_unavailable', message: 'BankID service is temporarily unavailable' }, { status: 502 })
          }
          log.error('start failed: unexpected error', error)
          return NextResponse.json({ error: 'internal_error', message: 'Failed to start BankID session' }, { status: 500 })
        }
      },
    },

    {
      method: 'POST',
      path: '/bankid/poll',
      skipAuth: true,
      handler: async (request: Request) => {
        try {
          const flow = await readBankIdFlow(request)
          const pollBody = await request.json().catch(() => ({}))
          const isProbe = pollBody?.probe === true
          // The login and signup panels ask on every mount whether this
          // browser is mid-flow (the probe). "No" is the normal answer to
          // that question, so it is a 200 with nothing in it: as a 404 it was
          // the largest group of failed requests in production (about 330 a
          // day in November 2026) for a page that had done nothing wrong. An
          // active poll that has lost its flow still gets the 404 below.
          const nothingToResume = () => NextResponse.json({ data: null })
          if (!flow) {
            // No live flow in this browser: the tab is polling something that
            // has finished, expired, or never belonged to it. Terminal, not an
            // error, so the client can settle instead of spinning.
            log.info('poll no_session', { reason: 'no_flow', probe: isProbe })
            if (isProbe) return nothingToResume()
            return NextResponse.json({ error: 'no_session' }, { status: 404 })
          }

          // The caller says which mode it is showing, and a flow only answers
          // to its own. Without this a login session started on /login is
          // picked up by the signup panel (or the reverse) whenever the user
          // navigates between them. Deliberately NOT clearing: the flow is
          // still legitimate for the page that started it.
          if (!isBankIdFlowMode(pollBody?.mode) || pollBody.mode !== flow.mode) {
            log.info('poll no_session', { reason: 'mode_mismatch', probe: isProbe, session: flow.sessionId.slice(0, 8) })
            if (isProbe && isBankIdFlowMode(pollBody?.mode)) return nothingToResume()
            return NextResponse.json({ error: 'no_session' }, { status: 404 })
          }

          // The cookie is shared by every tab. A newer same-mode /start can
          // replace it while an older tab is still polling, so mode alone is
          // not enough: without the flow id, that stale tab would silently
          // follow and complete the newer person's identification. A mount
          // probe has no id yet and may discover it, but every active poll must
          // present the id returned by /start or by that probe.
          if (!isProbe && request.headers.get(BANKID_FLOW_ID_HEADER) !== flow.flowId) {
            log.info('poll no_session', { reason: 'flow_mismatch', session: flow.sessionId.slice(0, 8) })
            return NextResponse.json({ error: 'no_session' }, { status: 404 })
          }

          // Served from the cookie once /poll has sealed the identification
          // there. TIC hands a completed result out at most twice, and the
          // iPhone path (BankID reloads the tab, the mount probe polls, the
          // Fortsätt tap polls again) spent both before /complete got its
          // turn (#2471). After the first observation nothing here asks TIC.
          const sealed = openBankIdResult(flow)
          let result: Awaited<ReturnType<typeof pollBankIdSession>>
          if (sealed) {
            result = { sessionId: flow.sessionId, status: 'complete', user: sealed }
            log.info('poll status', { status: 'complete', source: 'cookie' })
          } else {
            try {
              result = await pollBankIdSession(flow.sessionId)
            } catch (error) {
              // TIC no longer knows this session (404), or answered 410 for an
              // expired one. Report it as no_session so the client settles
              // instead of counting it as a service outage.
              //
              // Deliberately does NOT clear the cookie. A clearing Set-Cookie is
              // untargeted: a slow response about a dead session would delete
              // whatever flow is in the jar by the time it lands, including one
              // the user has just started in another tab. The stale cookie is
              // harmless (it answers no_session again and expires on its own),
              // whereas deleting a live flow costs a billable session.
              // TIC also answers an order BankID has already expired with a
              // 4xx "invalidParameters: No such order": the same outcome.
              if (error instanceof TICAPIError && (error.statusCode === 404 || error.statusCode === 410 ||
                (!!error.statusCode && error.statusCode >= 400 && error.statusCode < 500 && /no such order/i.test(error.message)))) {
                log.info('poll no_session', {
                  reason: 'tic_gone',
                  statusCode: error.statusCode,
                  session: flow.sessionId.slice(0, 8),
                })
                return NextResponse.json({ error: 'no_session' }, { status: 404 })
              }
              throw error
            }

            // An expired-session body comes back with no `status` at all
            // (identityFetch returns a 410 body verbatim). Same treatment.
            if (!result?.status) {
              log.info('poll no_session', { reason: 'no_status', session: flow.sessionId.slice(0, 8) })
              return NextResponse.json({ error: 'no_session' }, { status: 404 })
            }

            if (result.status !== 'pending') {
              log.info('poll status', {
                status: result.status,
                hintCode: result.hintCode,
                hasUser: !!result.user?.personalNumber,
                source: 'tic',
              })
            }

            if (result.status === 'collected') {
              // TIC has already handed this result out (both deliveries went
              // to responses this browser never kept, or to a cookie from
              // before the seal existed) and will not again. Terminal: say so,
              // so the tab settles instead of polling to its deadline. The
              // message reaches the panel as-is, so it is Swedish.
              log.warn('poll: result already collected by TIC, none sealed here', {
                session: flow.sessionId.slice(0, 8),
              })
              result = {
                ...result,
                status: 'failed',
                user: undefined,
                message: 'BankID-identifieringen gick inte att hämta. Försök igen.',
              }
            }
          }

          // Whitelist the fields the UI renders. The raw TIC payload carries
          // user.personalNumber, which the client has never used and must
          // never receive: this endpoint is skipAuth, so anything it returns
          // is readable by whoever holds the flow cookie.
          //
          // The name (givenName/surname) is withheld from a PROBE. A probe runs
          // before the person here has confirmed the flow is theirs, so
          // returning the name would hand a stranger's identity to whoever
          // opened the page on a shared machine, defeating the confirm card.
          // The signup e-mail step needs the name, but it is reached only
          // through the active poll loop (no probe mode), which does get it.
          const response = NextResponse.json({
            data: {
              flowId: isProbe ? flow.flowId : undefined,
              status: result.status,
              message: result.message,
              hintCode: result.hintCode,
              qrStartToken: result.qrStartToken,
              qrStartSecret: result.qrStartSecret,
              user: !isProbe && result.user
                ? { givenName: result.user.givenName, surname: result.user.surname }
                : undefined,
            },
          })

          // A failed or cancelled order is over. Not cleared here for the same
          // reason as the dead-session branch above: the Set-Cookie cannot be
          // aimed at one flow, so a late response would delete a newer one.
          // The client settles on this status, and the cookie expires.
          if (result.status === 'complete') {
            // Identification is done; what remains is the signup e-mail step,
            // which is a person typing. Re-issue with the longer window on
            // EVERY completed poll, sealed or not, so the budget runs from the
            // last poll the person made (the Fortsätt tap on a reloaded tab),
            // not from the mount probe that happened to see completion first;
            // MAX_TOTAL_LIFE caps the chain. The first observation also seals
            // the identification so no later read has to ask TIC.
            await setBankIdFlowCookies(response, {
              ...flow,
              result: flow.result ?? sealIfPossible(result.user),
              expiresAt: Date.now() + FLOW_VERIFIED_WINDOW_SECONDS * 1000,
            })
          }
          return response
        } catch (error) {
          if (error instanceof TICAPIError) {
            if (error.code === 'RATE_LIMIT_EXCEEDED') {
              return NextResponse.json({ error: 'rate_limit', message: 'Rate limit exceeded' }, { status: 429 })
            }
            if (error.code === 'TIMEOUT') {
              log.error('poll timed out: TIC Identity API unreachable')
              return NextResponse.json({ error: 'service_unavailable', message: 'BankID service is not responding' }, { status: 503 })
            }
            log.error('poll failed: TIC API error', { statusCode: error.statusCode, code: error.code, message: error.message })
            return NextResponse.json({ error: 'service_unavailable', message: 'BankID service is temporarily unavailable' }, { status: 502 })
          }
          log.error('poll failed: unexpected error', error)
          return NextResponse.json({ error: 'internal_error', message: 'Failed to poll BankID session' }, { status: 500 })
        }
      },
    },

    {
      method: 'POST',
      path: '/bankid/complete',
      skipAuth: true,
      handler: async (request: Request) => {
        try {
          // Session id and mode come from the signed cookie, never the body:
          // a caller who could name both could complete any session it had
          // seen, in whatever flow suited it.
          const flow = await readBankIdFlow(request)
          if (!flow) {
            log.warn('complete refused', { reason: 'no_flow' })
            return NextResponse.json(
              { error: 'session_invalid', message: 'BankID-sessionen är inte längre giltig. Försök igen.' },
              { status: 400 }
            )
          }
          const { sessionId, mode } = flow

          // The shared cookie may have been replaced by a newer flow after
          // this tab started. Only the tab that started or explicitly resumed
          // the current flow may complete it.
          if (request.headers.get(BANKID_FLOW_ID_HEADER) !== flow.flowId) {
            log.warn('complete refused', { reason: 'flow_mismatch', session: sessionId.slice(0, 8) })
            return NextResponse.json(
              { error: 'session_invalid', message: 'BankID-sessionen är inte längre giltig. Försök igen.' },
              { status: 400 }
            )
          }

          if (mode === 'link') {
            // Linking runs on the authenticated /bankid/link route, which
            // proves who is being linked. Completing a link flow here would
            // create or sign in an account off a session opened for something
            // else entirely.
            log.warn('complete refused', { reason: 'link_mode', session: sessionId.slice(0, 8) })
            return NextResponse.json(
              { error: 'session_invalid', message: 'BankID-sessionen är inte längre giltig. Försök igen.' },
              { status: 400 }
            )
          }

          const body = await request.json().catch(() => ({}))
          const trimmedEmail = typeof body?.email === 'string'
            ? body.email.trim().toLowerCase()
            : undefined

          if (mode === 'signup' && !trimmedEmail) {
            log.warn('complete refused', { reason: 'signup_no_email', session: sessionId.slice(0, 8) })
            return NextResponse.json(
              { error: 'email is required for signup' },
              { status: 400 }
            )
          }

          /**
           * Every exit from here clears the flow, so a session is usable
           * exactly once. Two tabs that both observe completion cannot both
           * mint a magic link: the second finds no cookie and gets
           * session_invalid, instead of a generateLink that silently
           * invalidates the first tab's link and breaks the sign-in.
           */
          const settle = (response: NextResponse): NextResponse => {
            clearBankIdFlowCookies(response)
            return response
          }

          // The identification this flow completed with: sealed in the cookie
          // by /poll, or (older cookies) fetched from TIC once. The message
          // surfaces directly in the register-page toast, so it must be Swedish.
          const user = await completedUserFor(flow, 'complete')
          if (!user) {
            return settle(NextResponse.json(
              { error: 'session_invalid', message: 'BankID-sessionen är inte längre giltig. Försök igen.' },
              { status: 400 }
            ))
          }

          const { personalNumber, givenName, surname, name } = user
          const pnrHash = hashPersonalNumber(personalNumber)
          const supabase = createServiceClient()

          // Look up existing BankID identity. email_verified_at NULL means the
          // address on the account was never proven (pending signup): such an
          // identity signs nobody in and is not "linked" for signup purposes.
          const { data: existing, error: lookupError } = await supabase
            .from('bankid_identities')
            .select('user_id, email_verified_at')
            .eq('personal_number_hash', pnrHash)
            .single()

          // PGRST116 is .single() finding no row, which is the normal "not
          // linked" answer. Anything else (schema behind the code, connection
          // lost) must not read as "no account": that would send every
          // returning BankID user to signup. Not settled, so the completed
          // identification survives a retry.
          if (lookupError && lookupError.code !== 'PGRST116') {
            log.error('bankid_identities lookup failed', {
              code: lookupError.code,
              message: lookupError.message,
            })
            return NextResponse.json(
              { error: 'service_unavailable', message: 'Tillfälligt fel. Försök igen om en stund.' },
              { status: 503 }
            )
          }

          if (mode === 'login') {
            if (!existing) {
              // Terminal for a login flow: the user is sent to signup, which
              // starts its own session.
              return settle(NextResponse.json({
                error: 'no_account',
                givenName,
                surname,
              }, { status: 404 }))
            }

            // Returning user. Load the account before deciding anything: a
            // pending identity is refused (never a magic link), see
            // refusePendingLogin.
            const { data: userData } = await supabase.auth.admin.getUserById(existing.user_id)

            if (existing.email_verified_at === null) {
              return settle(
                await refusePendingLogin(
                  supabase,
                  existing.user_id,
                  userData?.user,
                  { givenName, surname },
                  request,
                )
              )
            }

            if (!userData?.user?.email) {
              // Data problem, not a transient one: an identity with no user
              // email will never complete. settle() so it is not re-offered as
              // a resumable flow on the next page load.
              return settle(NextResponse.json(
                { error: 'session_invalid', message: 'User account not found' },
                { status: 500 }
              ))
            }

            // Claim the session BEFORE minting anything. Two tabs sharing this
            // browser's flow cookie can both arrive here; only one may mint,
            // because the second magic link invalidates the first.
            if (!await consumeBankIdSession(supabase, sessionId)) {
              log.warn('complete refused', { reason: 'already_consumed', mode, session: sessionId.slice(0, 8) })
              return settle(NextResponse.json(
                { error: 'session_invalid', message: 'BankID-sessionen är inte längre giltig. Försök igen.' },
                { status: 400 }
              ))
            }

            const { data: link, error: linkError } = await supabase.auth.admin.generateLink({
              type: 'magiclink',
              email: userData.user.email,
            })

            if (linkError || !link?.properties?.hashed_token) {
              log.error('generateLink failed for login', { message: linkError?.message, code: linkError?.code })
              // The session is already consumed, so a retry would fail with
              // session_invalid anyway; settle() clears the cookie now instead
              // of leaving a spent flow to be re-offered as resumable.
              return settle(NextResponse.json(
                { error: 'Failed to create session' },
                { status: 500 }
              ))
            }

            // Refresh enrichment so /select-company sees current Bolagsverket roles.
            await refreshCompanyRoles(sessionId, existing.user_id, personalNumber, supabase)

            // settle(): the magic link is minted, so the flow is spent. A
            // second tab reaching here would mint another and invalidate this
            // one; it now gets session_invalid instead.
            return settle(NextResponse.json({
              data: {
                tokenHash: link.properties.hashed_token,
                type: 'magiclink',
                isNewUser: false,
              },
            }))
          }

          // mode === 'signup'
          if (existing && existing.email_verified_at !== null) {
            // Terminal: this BankID already has an account, so the answer is
            // to sign in, not to retry this session.
            return settle(NextResponse.json(
              { error: 'already_linked', message: 'This BankID is already linked to an account' },
              { status: 409 }
            ))
          }

          if (existing) {
            // Pending identity from an earlier signup by this same BankID.
            // Not settled: the identification is still good, only the stale
            // link is in the way. A failure here is transient by nature.
            if (!await clearStalePendingSignup(supabase, existing.user_id)) {
              return NextResponse.json(SIGNUP_FAILED, { status: 500 })
            }
          }

          const host = forwardedHost(request)

          // Invite-only brand domain gate (product decision 2026-08-27):
          // same rule POST /api/auth/signup enforces on the email path. Runs
          // AFTER the existing-identity check so a returning user's login is
          // never blocked, and before anything is created or consumed:
          // deliberately NOT settled, so the visitor keeps the completed
          // BankID identification if the byrå allowlists them mid-flow.
          const gateResult = await evaluateBrandSignupGate({
            host,
            email: trimmedEmail!,
            inviteToken: readInviteTokenFromCookieHeader(request.headers.get('cookie')),
          })
          if (!gateResult.allowed && 'lookupFailed' in gateResult) {
            // Transient brands-table error: fail safe, do not create the
            // account. Not settled, so the completed BankID flow can retry.
            return NextResponse.json(
              {
                error: 'brand_lookup_failed',
                message: 'Tillfälligt fel. Försök igen om en stund.',
              },
              { status: 503 }
            )
          }
          if (!gateResult.allowed) {
            return NextResponse.json(
              {
                error: 'signup_not_allowed',
                message: 'Registrering på den här domänen kräver inbjudan.',
              },
              { status: 403 }
            )
          }

          // Create new Supabase user. Email uniqueness is checked by createUser
          // itself against auth.users: do NOT pre-check profiles.email instead.
          // The profile mirror can lack the address while the auth row still
          // holds it (anonymize_user_account scrubs profiles.email but keeps the
          // auth tombstone), which used to fall through to a dead-end 500 here.
          //
          // email_confirm: false. The address came from the request body and
          // nothing has proven it belongs to the person holding the BankID.
          // Confirming it here let anyone open an account on a stranger's
          // address and keep a BankID login into it after the stranger adopted
          // it (account pre-hijacking, security audit 2026-09). The address is
          // confirmed by the mail sent below, and only then does the identity
          // count (see lib/auth/pending-bankid.ts).
          //
          // The password is one the person never sees, so it must pass the
          // project's GoTrue password policy on its own: generateAuthPassword
          // carries every character class a policy can require. A plain
          // base64url string has a symbol only by luck, and about one signup
          // in four was refused as weak_password while symbols were required.
          const randomPassword = generateAuthPassword()
          const { data: newUser, error: createError } = await supabase.auth.admin.createUser({
            email: trimmedEmail!,
            email_confirm: false,
            password: randomPassword,
            user_metadata: { full_name: name },
          })

          if (createError || !newUser?.user) {
            // Email already registered (including deleted-account tombstones,
            // which keep their email on purpose): refuse signup. Linking BankID
            // to an existing account must go through the authenticated
            // /bankid/link route so email ownership is proven by password login
            // first. (CWE-287)
            if (createError?.code === 'email_exists') {
              // The session id is a bearer credential for a personnummer at
              // TIC; a prefix is enough to correlate log lines.
              log.warn('bankid signup rejected: email already registered', {
                sessionIdPrefix: sessionId.slice(0, 8),
                pnrHashPrefix: pnrHash.slice(0, 8),
              })
              // Deliberately NOT settled: nothing was consumed and the user
              // may simply have typed the wrong address. Leaving the flow
              // alive lets them correct it without a second BankID round trip.
              return NextResponse.json(
                {
                  error: 'account_exists',
                  message: 'Det finns redan ett konto med den här e-postadressen. Logga in och koppla BankID under Inställningar.',
                },
                { status: 409 }
              )
            }
            log.error('createUser failed', {
              emailHashPrefix: crypto.createHash('sha256').update(trimmedEmail!).digest('hex').slice(0, 8),
              status: createError?.status,
              code: createError?.code,
              message: createError?.message,
            })
            return NextResponse.json(SIGNUP_FAILED, { status: 500 })
          }

          const userId = newUser.user.id

          // All-or-nothing signup: if any step after createUser fails, delete
          // the just-created user so the same email/BankID can retry cleanly.
          // Leaving the half-created account behind strands the user: a retry
          // hits account_exists/already_linked, but the account only has a
          // random password they never saw, so "log in instead" requires a
          // password reset. bankid_identities cascades on user delete.
          const rollbackSignup = async (step: string) => {
            const { error: deleteError } = await supabase.auth.admin.deleteUser(userId)
            if (deleteError) {
              log.error(`signup rollback after failed ${step} could not delete user: orphaned account`, {
                userId,
                message: deleteError.message,
              })
            }
          }

          // Mark the BankID link as PENDING, not linked: bankid_linked (which
          // skips TOTP MFA, lib/auth/mfa.ts) is set by /auth/callback once the
          // confirmation mail is clicked. has_password: false records that the
          // BankID signup gave them a random server-side password they will
          // never see; it gates MFA enrollment (see lib/auth/has-password.ts).
          const { error: metaError } = await supabase.auth.admin.updateUserById(userId, {
            app_metadata: { bankid_pending: true, has_password: false },
          })

          if (metaError) {
            log.error('signup app_metadata update failed', { message: metaError.message, code: metaError.code })
            await rollbackSignup('app_metadata update')
            return NextResponse.json(SIGNUP_FAILED, { status: 500 })
          }

          // Store BankID identity, unverified until the mail is clicked.
          const { error: insertError } = await supabase
            .from('bankid_identities')
            .insert({
              user_id: userId,
              personal_number_hash: pnrHash,
              personal_number_enc: encryptPersonalNumberForStorage(personalNumber),
              given_name: givenName,
              surname,
              email_verified_at: null,
            })

          if (insertError) {
            log.error('insert bankid_identities failed', { message: insertError.message, code: insertError.code })
            await rollbackSignup('bankid_identities insert')
            return NextResponse.json(SIGNUP_FAILED, { status: 500 })
          }

          // Claim the session before mailing. Placed after createUser so the
          // recoverable account_exists path above leaves the flow reusable,
          // and before the mail so two tabs cannot both send one.
          if (!await consumeBankIdSession(supabase, sessionId)) {
            log.warn('complete refused', { reason: 'already_consumed', mode, session: sessionId.slice(0, 8) })
            await rollbackSignup('session already consumed')
            return settle(NextResponse.json(
              { error: 'session_invalid', message: 'BankID-sessionen är inte längre giltig. Försök igen.' },
              { status: 400 }
            ))
          }

          // Mail the confirmation link to the typed address. The token never
          // reaches the browser: whoever reads that inbox proves the address,
          // and /auth/callback promotes the identity when they click.
          const sent = await sendBankIdSignupConfirmation({
            supabase,
            userId,
            email: trimmedEmail!,
            host,
          })

          // No clear answer from the email service: the mail may have arrived,
          // and rolling back would kill the link in it. The account stays, a
          // BankID login sends a new mail, and a new signup starts over.
          const mailUnconfirmed = !sent.ok && sent.outcomeUnknown === true
          if (mailUnconfirmed) {
            log.error('bankid signup confirmation mail: no clear answer, account kept', { message: sent.message })
          }

          if (!sent.ok && !mailUnconfirmed) {
            log.error('bankid signup confirmation mail failed', { step: sent.step, message: sent.message })
            await rollbackSignup(`confirmation mail (${sent.step})`)
            // The session was already consumed above, so this flow cannot be
            // retried; settle() clears it rather than leaving a spent,
            // rolled-back flow to be re-offered as resumable.
            return settle(NextResponse.json(
              { error: 'internal_error', message: 'Kunde inte skicka bekräftelsemailet. Försök igen.' },
              { status: 500 }
            ))
          }

          // The register page says creating an account accepts the terms and
          // the DPA: record it now the account exists and can no longer be
          // rolled back. Never fails the signup (logged with the user id).
          await recordSignupAcceptances(supabase, userId)

          // Enrichment (CompanyRoles): pre-fills /select-company picker.
          await refreshCompanyRoles(sessionId, userId, personalNumber, supabase)

          // settle(): account created and the mail is out. The flow is spent.
          // Same shape as POST /api/auth/signup, so the register page can show
          // its existing "check your inbox" screen. No session, no token.
          return settle(NextResponse.json({
            data: {
              status: 'confirmation_sent',
              email: trimmedEmail!,
              ...(mailUnconfirmed ? { mail_unconfirmed: true } : {}),
            },
          }))
        } catch (error) {
          if (error instanceof TICAPIError) {
            log.error('complete failed: TIC API error', { statusCode: error.statusCode, code: error.code, message: error.message })
            if (error.code === 'TIMEOUT') {
              return NextResponse.json(
                { error: 'service_unavailable', message: 'BankID service is not responding' },
                { status: 503 }
              )
            }
            return NextResponse.json(
              { error: 'service_unavailable', message: 'BankID verification failed' },
              { status: 502 }
            )
          }
          log.error('complete failed: unexpected error', error)
          return NextResponse.json(
            { error: 'internal_error', message: 'Failed to complete BankID authentication' },
            { status: 500 }
          )
        }
      },
    },

    {
      method: 'POST',
      // Was DELETE /bankid/:sessionId. The id is no longer something the
      // client knows, so cancelling is now "end whatever flow this browser
      // holds": it cannot be aimed at anyone else's session.
      path: '/bankid/cancel',
      skipAuth: true,
      handler: async (request: Request) => {
        // A malformed cookie must still be clearable rather than turning
        // Avbryt into a 500.
        const flow = await readBankIdFlow(request).catch(() => null) // see above: cleared all the same

        if (flow && request.headers.get(BANKID_FLOW_ID_HEADER) !== flow.flowId) {
          // A newer tab replaced the shared cookie. This caller may settle its
          // own stale UI, but it must not cancel or clear the newer flow.
          return NextResponse.json({ data: { cancelled: false, replaced: true } })
        }

        const response = NextResponse.json({ data: { cancelled: true } })
        clearBankIdFlowCookies(response)

        if (flow) {
          try {
            await cancelBankIdSession(flow.sessionId)
          } catch (error) {
            log.error('cancel failed', error)
          }
        }
        return response
      },
    },

    {
      method: 'POST',
      path: '/bankid/link',
      // Requires a Supabase session but NOT a company: a user who just
      // signed up (or hasn't finished onboarding) must be able to manage
      // their BankID connection from /settings/account. Without this flag
      // the dispatcher answers zero-company users COMPANY_CONTEXT_MISSING
      // (400). skipCompanyContext dispatches without ctx,
      // so the handler resolves the caller itself via requireAuth() (same
      // MFA/AAL2 enforcement the dispatcher applies).
      skipCompanyContext: true,
      handler: async (request: Request) => {
        try {
          const auth = await requireAuth()
          if (auth.error) return auth.error
          const userId = auth.user.id

          // Cookie, not body, and the mode must be the one the session was
          // opened for. Otherwise a session started to sign SOMEONE ELSE in
          // could be redirected into binding their personnummer to whoever is
          // currently logged in on this browser.
          const flow = await readBankIdFlow(request)
          if (!flow || flow.mode !== 'link') {
            log.warn('link refused', { reason: flow ? 'mode_mismatch' : 'no_flow' })
            return NextResponse.json(
              { error: 'session_invalid', message: 'BankID session is not complete' },
              { status: 400 }
            )
          }

          if (request.headers.get(BANKID_FLOW_ID_HEADER) !== flow.flowId) {
            log.warn('link refused', { reason: 'flow_mismatch', session: flow.sessionId.slice(0, 8) })
            return NextResponse.json(
              { error: 'session_invalid', message: 'BankID session is not complete' },
              { status: 400 }
            )
          }

          // The flow must belong to the caller. Mode alone is not enough: this
          // route binds a personnummer to whoever is authenticated right now,
          // so a link flow that someone else started and abandoned in this
          // browser would otherwise bind THEIR identity to THIS account, and
          // they could then sign in as this user with their own BankID.
          if (flow.userId !== userId) {
            log.warn('bankid link rejected: flow belongs to another user')
            return NextResponse.json(
              { error: 'session_invalid', message: 'BankID session is not complete' },
              { status: 400 }
            )
          }
          const { sessionId } = flow

          /** Linking is single-use for the same reason completing is. */
          const settle = (response: NextResponse): NextResponse => {
            clearBankIdFlowCookies(response)
            return response
          }

          // Sealed in the cookie by /poll, or (older cookies) fetched from
          // TIC once.
          const user = await completedUserFor(flow, 'link')
          if (!user) {
            return settle(NextResponse.json(
              { error: 'session_invalid', message: 'BankID session is not complete' },
              { status: 400 }
            ))
          }

          const { personalNumber, givenName, surname } = user
          const pnrHash = hashPersonalNumber(personalNumber)
          const supabase = createServiceClient()

          // A link of this account that was never confirmed counts for
          // nothing (lib/auth/pending-bankid.ts): this one replaces it.
          if (auth.user.app_metadata?.bankid_pending === true) {
            const { data: current } = await supabase.auth.admin.getUserById(userId)
            if (!current?.user || !await revokePendingIdentity(supabase, userId, current.user.app_metadata)) {
              return NextResponse.json({ error: 'Failed to link BankID' }, { status: 500 })
            }
          }

          // Check personnummer not already linked to another user
          const { data: existing } = await supabase
            .from('bankid_identities')
            .select('user_id')
            .eq('personal_number_hash', pnrHash)
            .single()

          if (existing && existing.user_id !== userId) {
            return settle(NextResponse.json(
              { error: 'already_linked', message: 'This BankID is already linked to another account' },
              { status: 409 }
            ))
          }

          if (existing && existing.user_id === userId) {
            // The account's own BankID: nothing to bind, but its roles may
            // never have been stored (the read at the link failed, or the link
            // is older than that read), and this identification can bring
            // them. Claimed like any other, so a second tab with the same one
            // gets the same answer and reads nothing.
            if (await consumeBankIdSession(supabase, sessionId)) {
              await refreshCompanyRoles(sessionId, userId, personalNumber, supabase)
            }
            return settle(NextResponse.json({ data: { linked: true, alreadyLinked: true } }))
          }

          // An account has one BankID (UNIQUE user_id, which still refuses
          // the insert below if this read fails): say that another is linked,
          // so the person is not asked to try the same one again.
          const { data: linkedToAccount } = await supabase
            .from('bankid_identities')
            .select('user_id')
            .eq('user_id', userId)
            .maybeSingle()
          if (linkedToAccount) {
            return settle(NextResponse.json(
              {
                error: 'other_bankid_linked',
                message: 'Ett annat BankID är redan kopplat till ditt konto. Byt det under Inställningar.',
              },
              { status: 409 }
            ))
          }

          // Single-use, same reason as /complete: two tabs sharing this
          // browser's flow must not both act on one identification.
          if (!await consumeBankIdSession(supabase, sessionId)) {
            log.warn('link refused', { reason: 'already_consumed', session: sessionId.slice(0, 8) })
            return settle(NextResponse.json(
              { error: 'session_invalid', message: 'BankID session is not complete' },
              { status: 400 }
            ))
          }

          // Link BankID to current user. The caller is authenticated, so the
          // address on the account is already theirs: verified from the start
          // (the column has no default; NULL would make this a pending link
          // that refuses to sign in).
          const { error: insertError } = await supabase
            .from('bankid_identities')
            .insert({
              user_id: userId,
              personal_number_hash: pnrHash,
              personal_number_enc: encryptPersonalNumberForStorage(personalNumber),
              given_name: givenName,
              surname,
              email_verified_at: new Date().toISOString(),
            })

          if (insertError) {
            log.error('link insert failed', { message: insertError.message, code: insertError.code })
            // Session already consumed above, so the flow is spent; clear it.
            return settle(NextResponse.json(
              { error: 'Failed to link BankID' },
              { status: 500 }
            ))
          }

          // Read-merge-write: updateUserById REPLACES app_metadata wholesale
          // (see app/api/account/password/route.ts). Passing just
          // { bankid_linked: true } would wipe has_password for users who
          // already set one, they'd then be incorrectly shown the
          // set-password banner on their next session.
          const { data: priorUser } = await supabase.auth.admin.getUserById(userId)
          const priorMeta = priorUser?.user?.app_metadata ?? {}
          await supabase.auth.admin.updateUserById(userId, {
            app_metadata: { ...priorMeta, bankid_linked: true },
          })

          // Roles count only when read after the link
          // (lib/company-lookup/signatory.ts). Without this the account has
          // none until the person next signs in with BankID.
          await refreshCompanyRoles(sessionId, userId, personalNumber, supabase)

          return settle(NextResponse.json({ data: { linked: true } }))
        } catch (error) {
          if (error instanceof TICAPIError) {
            log.error('link failed: TIC API error', { statusCode: error.statusCode, code: error.code, message: error.message })
            return NextResponse.json(
              { error: 'service_unavailable', message: 'BankID service is temporarily unavailable' },
              { status: 502 }
            )
          }
          log.error('link failed: unexpected error', error)
          return NextResponse.json(
            { error: 'internal_error', message: 'Failed to link BankID' },
            { status: 500 }
          )
        }
      },
    },

    {
      method: 'POST',
      path: '/bankid/unlink',
      // Requires a Supabase session but NOT a company: see /bankid/link.
      // A brand-new BankID signup (zero companies) must be able to undo
      // the connection from /settings/account.
      skipCompanyContext: true,
      handler: async (_request: Request) => {
        try {
          const auth = await requireAuth()
          if (auth.error) return auth.error
          const userId = auth.user.id

          const supabase = createServiceClient()

          // Delete bankid_identities row
          const { error: deleteError } = await supabase
            .from('bankid_identities')
            .delete()
            .eq('user_id', userId)

          if (deleteError) {
            log.error('unlink delete failed', { message: deleteError.message, code: deleteError.code })
            return NextResponse.json({ error: 'Failed to unlink BankID' }, { status: 500 })
          }

          // Clear app_metadata.bankid_linked so MFA enforcement resumes.
          // Read-merge-write: updateUserById REPLACES app_metadata wholesale
          // (same rationale as /bankid/link above). Writing only
          // { bankid_linked: false } would wipe has_password: a BankID-only
          // user (has_password: false) would then be inferred as HAVING a
          // password (lib/auth/has-password.ts) and could strand themselves
          // with no working login method.
          const { data: priorUser } = await supabase.auth.admin.getUserById(userId)
          const priorMeta = priorUser?.user?.app_metadata ?? {}
          await supabase.auth.admin.updateUserById(userId, {
            app_metadata: { ...priorMeta, bankid_linked: false },
          })

          return NextResponse.json({ data: { unlinked: true } })
        } catch (error) {
          log.error('unlink failed', error)
          return NextResponse.json({ error: 'Failed to unlink BankID' }, { status: 500 })
        }
      },
    },
    {
      method: 'GET',
      path: '/search',
      // Onboarding's orgnr field also accepts a company name: one Lens call
      // returns up to five hits in /lookup's shape so a pick needs no second
      // call. User is authenticated but may not yet have a company. A sole
      // trader's firm is a hit only when it is the caller's own (its org
      // number is their BankID personnummer): a name is no proof of whose
      // firm it is, and every hit ships its number and register data to the
      // browser (crm#1456). See offerableSearchHits.
      skipCompanyContext: true,
      handler: async (request: Request) => {
        const log = console
        const auth = await requireAuth()
        if (auth.error) return auth.error
        const url = new URL(request.url)
        const query = (url.searchParams.get('q') ?? '').trim()

        if (query.length < COMPANY_SEARCH_MIN_CHARS) {
          return NextResponse.json(
            { error: `q must be at least ${COMPANY_SEARCH_MIN_CHARS} characters` },
            { status: 400 }
          )
        }

        try {
          const [found, ownHash] = await Promise.all([
            searchCompaniesForLookup(query, { purpose: 'onboarding_lookup' }),
            ownPersonalNumberHash(auth.supabase, auth.user.id),
          ])
          const hits = offerableSearchHits(
            found,
            (hit) => ({ orgNumber: hit.orgNumber, legalForm: hit.result.legalEntityType }),
            ownHash,
          )
          if (hits.length === 0) {
            return NextResponse.json({ error: 'Company not found' }, { status: 404 })
          }
          return NextResponse.json({ data: hits })
        } catch (error) {
          return handleTicError(error, log, 'search', query, 'Failed to search companies')
        }
      },
    },
  ],

  eventHandlers: [],
}
