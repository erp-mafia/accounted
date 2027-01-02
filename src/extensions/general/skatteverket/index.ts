import { fetchAllRows } from '@/lib/supabase/fetch-all'
import type { StoredSkattekontoTransaction } from '@/types/skatteverket'
import { z } from 'zod'
import { requestCspNonce } from '@/lib/security/csp'
import { renderPopupOutcomePage } from '@/lib/branding/popup-outcome-page'
import { filesIncomeReturn, parseEntityType, resolveCompanyEntityType } from '@/lib/company/entity-type'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { Extension, ExtensionContext } from '@/lib/extensions/types'
import { NextResponse, after } from 'next/server'
import { isTimeoutError, SKATTEVERKET_EXCHANGE_TIMEOUT_MS, TimeoutError } from '@/lib/http/fetch-with-timeout'
import { capabilityBlockedResponse, hasCapabilityOrThrow, requireCapability } from '@/lib/entitlements/has-capability'
import { CAPABILITY } from '@/lib/entitlements/keys'
import { isMembershipActive } from '@/lib/entitlements/multi-user'
import { isConfinedRole } from '@/lib/auth/confined-role'
import { isUuid } from '@/lib/invariants/uuid'
import { buildAuthorizeUrl, exchangeCodeForTokens, generatePkcePair } from './lib/oauth'
import { actionableAuthorizationRefusal, skatteverketConnectorMode, startConnectorAuthorization } from './lib/connector-mode'
import { isConnectorState, verifyConnectorState } from '@/lib/connect/hosted/state'
import {
  requireFlowInitiator,
  FLOW_INITIATOR_MISMATCH_MESSAGE,
} from '@/lib/auth/oauth-flow-binding'
import {
  consumeOAuthFlowHandoff,
  consumeOAuthFlowState,
  createOAuthFlow,
  inspectOAuthFlowHandoff,
  inspectOAuthFlowState,
  mintOAuthFlowHandoff,
  peekOAuthFlowHandoff,
  peekOAuthFlowState,
  purgeExpiredOAuthFlows,
  requestMatchesOrigin,
  resolveOAuthOrigin,
  type OAuthFlow,
  type UsedOAuthFlow,
} from '@/lib/auth/oauth-flows'
import { newSkvOAuthState } from './lib/oauth-routing'
import { storeTokens, getTokens, deleteTokens, getTokenHealth } from './lib/token-store'
import { skvRequest, SkatteverketAuthError, getSkatteverketEnvironment, isApigwClientRefusal, skvUnreachable, skvUnavailableAnswer } from './lib/api-client'
import { skvAuthCodeToStructured } from './lib/error-map'
import {
  buildMomsuppgift,
  orgNumberMissingRefusal,
  resolveRedovisare,
  type VatDeclarationPrep,
} from './lib/declaration-prep'
import {
  lockVatDraft,
  readVatDeclarationForFiling,
  submitVatDeclarationChain,
  VAT_LOCKED_UNANSWERED_SV,
  vatDeclarationIncompleteFailure,
} from './lib/vat-submit'
import { readVatRefusal, SKV_SERVICE_FAILING_SV, type VatRefusal, type VatRefusalStep } from './lib/vat-refusal'
import { awaitingSignatureOf, expiredLockOf } from './lib/submission-state'
import { lockedSubmissionState } from './lib/vat-lock-state'
import { vatLockOf } from '@/lib/skatteverket/inlamnat'
import { readKontrollResultat } from '@/lib/skatteverket/kontroll'
import {
  agiRunTarget,
  createAgiSigningLink,
  submitAgiChain,
  submitAgiUnderlag,
  type AgiStepFailure,
} from './lib/agi-submit'
import { completeTaxDeadline } from '@/lib/deadlines/complete-tax-deadline'
import { VAT_FILING_DEADLINE_TYPES } from '@/lib/vat/filing-record'
import { vatPeriodTaxLabel } from '@/lib/vat/filing-record-store'
import { getSystemAuthMode, isSystemAuthConfigured, getOmbudOrgNumber, getSystemCertInfo } from './lib/system-auth/config'
import {
  getConnection,
  getOmbudClaimStanding,
  markConnectionRevoked,
  recordProbeResult,
} from './lib/connection-store'
import { errorResponse, errorResponseFromCode, extractBookkeepingDetails, isTransientFailure } from '@/lib/errors/get-structured-error'
import { toError } from '@/lib/errors/to-error'
import { dbError } from '@/lib/errors/db-error'
import { userFacingFailure } from '@/lib/errors/get-error-message'
import { isOutage } from '@/lib/errors/outage'
import { thrownRefusal, withoutDatabaseText } from '@/lib/pending-operations/thrown-refusal'
import { isBookkeepingError } from '@/lib/bookkeeping/errors'
import { currentSkvEnvironment, hasOmbudReadAccess, resolveReadAuth, resolveUserReadAuth } from './lib/resolve-auth'
import { probeCompanyGrants } from './lib/grant-probe'
import { formatRedovisare } from '@/lib/skatteverket/format'
import { FilingIdentityError, orgNumberKey, sameOrgNumber } from '@/lib/invariants/org-number'
import { readCompanyOrgNumber } from '@/lib/company/org-number'
import { isSkvSessionRefreshable } from '@/lib/skatteverket/session-lifetime'
import { ombudAppointment, ombudCheckOutcome, ombudNothingToSign } from '@/lib/skatteverket/ombud-appointment'
import { ombudVerifyRetryAfterSeconds } from '@/lib/skatteverket/ombud-verify-retry'
import { resolveSkattekontoAccount, type SkattekontoLedgerAccount } from '@/lib/skatteverket/skattekonto-account'
import { listSkattekontoPaymentDue } from '@/lib/worklist/categories'
import { readSkattekontoOpeningDate, whereSkatteverketRow } from '@/lib/skatteverket/skattekonto-open-rows'
import { isSkattekontoNotInBooksRefusal, readSkattekontoInBooksOrDefault } from '@/lib/company/skattekonto-in-books'
import { getErrorEntry, type StructuredErrorEntry } from '@/lib/errors/structured-errors'
import {
  createUtseOmbudDeepLink,
  OMBUD_COMPANY_GUIDE_URL,
  OMBUD_ROLE_KEYS,
  OmbudApiError,
  ombudDeepLinkLastDay,
  type UtseOmbudDeepLink,
} from './lib/ombud-client'
import { createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { ombudLinkEmail } from '@/lib/email/ombud-link-templates'
import {
  claimOmbudLinkMail,
  draftOmbudLinkMail,
  sendOmbudLinkMail,
  type OmbudLinkMail,
  type OmbudLinkMailDraft,
} from '@/lib/email/send-ombud-link'
import { createExtensionContext } from '@/lib/extensions/context-factory'
import type {
  SkvSubmitResult,
  SkattekontoBookCommitResult,
} from '@/lib/pending-operations/skatteverket-commit'
import {
  agiGetKvittenser,
  agiLasUppPeriod,
} from './lib/agi-client'
import {
  previewSkattekontoSync,
  runSkattekontoSync,
  syncSkattekontoNow,
  validateAgiUppgift,
} from './lib/core-actions'
import type { SkvActionFailure } from '@/lib/skatteverket/extension-actions'
import type { OmbudLinkRefusalCode, OmbudLinkServices } from '@/lib/skatteverket/ombud-link'
import {
  SKATTEKONTO_BALANCE_SNAPSHOT_KEY,
  SKATTEKONTO_LAST_SYNCED_AT_KEY,
  SKATTEKONTO_UNAVAILABLE_KEY,
  type SkattekontoUnavailableState,
} from './lib/skattekonto-sync'
import { fetchDeclarationView, fetchVatDeclarationStatus } from './lib/declaration-status'
import { runPostConnectRefresh } from './lib/post-connect-refresh'
import { declarationKvittens, filedRunIds, newestAgiKvittens, promoteAgiDeclaration } from './lib/agi-kvittens-reconcile'
import { isSalaryExtraRunsEnabled } from '@/lib/env/salary-extra-runs-switch'
import { recordAgiKvittenser } from './lib/agi-kvittens-history'
import { readAgiSubmissionStatus } from './lib/agi-submission-status'
import {
  attachBookingSuggestions,
  bokforSkattekontoTransaction,
  bokforSkattekontoTransactionsBatch,
  failedBeforeAnyBooking,
  DUPLICATE_REASON_MAX_LENGTH,
  findSkattekontoLedgerHolding,
  ledgerHoldOfRows,
  normaliseDuplicateReason,
  SkattekontoBookingError,
} from './lib/skattekonto-booking'
import {
  findGroupMatchCandidates,
  findMatchCandidates,
  findMatchSuggestionsBulk,
  matchSkattekontoToEntry,
  SkattekontoMatchError,
} from './lib/skattekonto-match'
import { splitTransactions } from './lib/skattekonto-buckets'
import type { SkattekontoBalanceSnapshot } from './types'
import type { VatPeriodType } from '@/types'
import type { SkattekontoLedgerCoverInfo } from '@/types/skatteverket'
import { createLogger } from '@/lib/logger'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { setSkattekontoRowIgnored, SkattekontoLinkError } from '@/lib/skatteverket/skattekonto-link'
import { isSkatteverketEnabled } from '@/lib/skatteverket/enabled'
import { incomeTaxApiAvailable } from '@/lib/skatteverket/income-tax-api'
import { getIncomeTaxStatuses, isIncomeTaxIdentity, statusForYear } from './lib/income-tax-client'
import {
  FILED_QUESTIONS,
  filedQuestion,
  openSendQuestions,
  resultNotCarriedSv,
  yearNotEndedSv,
  type FiledQuestion,
  type IncomeTaxSendQuestions,
} from './lib/income-tax-send-check'
import {
  keptIncomeTaxStatus,
  recordIncomeTaxStatus,
  savedUnderlagState,
  statusBeforeUpload,
  type StoredIncomeTaxStatus,
} from './lib/income-tax-status'
import {
  latestIncomeTaxSubmissions,
  MAY_BE_SAVED,
  type IncomeTaxAttempt,
  type IncomeTaxAttempts,
  type IncomeTaxUploadResult,
} from './lib/income-tax-submissions'
import { buildIncomeTaxUnderlag, uploadIncomeTaxReturn, xbrlSha256, type IncomeTaxYear } from './lib/income-tax-upload'
import { IncomeTaxXbrlPeriodNotSupportedError, IncomeTaxXbrlRefusedError } from '@/lib/reports/income-tax-xbrl'
import { isSandboxCompanyOrThrow, sandboxBlockedResponse } from '@/lib/sandbox/guard'

const log = createLogger('skatteverket')

// Every state or handoff failure on the unauthenticated callback gets this
// one message: unknown, forged, expired, replayed, wrong origin. Telling the
// caller which one would make the route an oracle for live flows; the server
// log names the check that refused.
const SKV_STATE_REJECTED_MESSAGE =
  'Anslutningen kunde inte verifieras (ogiltig eller förbrukad state). Stäng fliken och försök ansluta igen.'

// How long after the first delivery consumed the state a second delivery
// waits for that first one to store the connection: the token exchange's
// own timeout plus the hops and the store around it. A phone that opens
// Skatteverket's redirect in two tabs sends both within a few seconds.
const SKV_REPLAY_WAIT_AFTER_USE_MS = SKATTEVERKET_EXCHANGE_TIMEOUT_MS + 7_000
const SKV_REPLAY_POLL_MS = 500

// Answered only when the session vanished between the identity check and
// the consume (a race, not the normal path: a session-less arrival is sent
// to login BEFORE the flow is spent and resumes from there).
const SKV_SESSION_MISSING_MESSAGE =
  'Sessionen har gått ut. Stäng fliken, logga in och försök ansluta igen.'

// The callback's answer when the code exchange or the token store fails with
// no sentence of its own. The thrown text is for the log: a failed store has
// carried the database host and an edge error page to the person (crm#1944).
const SKV_CONNECT_FAILED_MESSAGE =
  'Ett tekniskt fel uppstod när anslutningen till Skatteverket skulle slutföras. Försök ansluta igen med BankID.'

// What the callback says for an OAuth error Skatteverket's login sent the
// browser back with (RFC 6749 4.1.2.1). Skatteverket's own description goes
// to the log; the page says what happened and what to do next.
const SKV_CONSENT_DENIED_MESSAGE =
  'Inloggningen hos Skatteverket avbröts eller godkändes inte. Anslut igen och slutför med BankID.'
const SKV_CONSENT_UNAVAILABLE_MESSAGE =
  'Skatteverkets inloggning svarar inte just nu. Försök ansluta igen om en stund.'
const SKV_CONSENT_FAILED_MESSAGE =
  'Skatteverket kunde inte slutföra inloggningen. Försök ansluta igen.'

/** The callback's own sentences for a refused login: the only text a handoff may put on the page. */
const SKV_CONSENT_MESSAGES: ReadonlySet<string> = new Set([
  SKV_CONSENT_DENIED_MESSAGE,
  SKV_CONSENT_UNAVAILABLE_MESSAGE,
  SKV_CONSENT_FAILED_MESSAGE,
])

function skvConsentErrorMessage(code: string): string {
  if (code === 'access_denied') return SKV_CONSENT_DENIED_MESSAGE
  if (code === 'server_error' || code === 'temporarily_unavailable') return SKV_CONSENT_UNAVAILABLE_MESSAGE
  return SKV_CONSENT_FAILED_MESSAGE
}

// The sentence every other Skatteverket door answers for a failure no branch
// has words for (handleSkvError, mapServiceError).
const SKV_UNEXPECTED_FAILURE_MESSAGE =
  'Ett tekniskt fel uppstod i kontakten med Skatteverket. Försök igen om en stund.'

/**
 * What a person reads when a Skatteverket call, or our own bookkeeping around
 * it, failed in a way no branch has a sentence for. The thrown text is kept
 * only when it was written in Swedish for the person (userFacingFailure);
 * anything else stays in the log. The token store runs inside every call (a
 * refresh stores the new pair), so its raw failure reached the page from any
 * of these doors, not only from the callback (crm#1944).
 */
function skvUnexpectedFailureMessage(err: unknown): string {
  if (isTimeoutError(err)) return skvUnavailableAnswer().messageSv
  // A Swedish label in front of the database's words does not make them ours.
  return withoutDatabaseText({ error: userFacingFailure(err, SKV_UNEXPECTED_FAILURE_MESSAGE), status: 500 }).error
}

/**
 * For a candidates answer with nothing to offer: the unlinked verifikat on
 * 1630 that already hold every given row (a summarised verifikat, crm#1043,
 * or the one verifikat the ledger plan assigns them to, PH 171), by the same
 * check the booking guard runs (ledgerHoldOf), so the dialogs point at the
 * link instead of telling the user to book the rows. Null when not all rows
 * are held, and when the bridge cannot be read: this only informs, the
 * booking guard itself fails closed.
 */
async function coverForRows(
  supabase: SupabaseClient,
  companyId: string,
  ids: string[],
): Promise<SkattekontoLedgerCoverInfo | null> {
  try {
    return ledgerHoldOfRows(await findSkattekontoLedgerHolding(supabase, companyId), ids)
  } catch (err) {
    log.warn('skattekonto candidates: ledger cover could not be read; no link is pointed at', {
      companyId,
      error: err instanceof Error ? err.message : String(err),
    })
    return null
  }
}

// Body for POST /skattekonto/transaktioner/bokfor-batch. Capped at 200 ids:
// a full year of skattekonto events fits comfortably, and the sequential
// draft+commit loop stays well inside the dispatcher's time budget.
// allow_duplicate_ids: rows to book even though the ledger already holds the
// event (LEDGER_TWIN_EXISTS, LEDGER_COVER_EXISTS, LEDGER_DIRECT_EXISTS); an explicit per-row
// choice that needs duplicate_reason, which the verifikat notes carry.
const SkattekontoBokforBatchSchema = z
  .object({
    ids: z.array(z.string().uuid()).min(1).max(200),
    voucher_series: z.string().regex(/^[A-Z]$/).optional(),
    allow_duplicate_ids: z.array(z.string().uuid()).max(200).optional(),
    duplicate_reason: z.string().max(DUPLICATE_REASON_MAX_LENGTH).optional(),
  })
  .refine((b) => !b.allow_duplicate_ids?.length || normaliseDuplicateReason(b.duplicate_reason) !== null, {
    message: 'duplicate_reason',
  })

// Rows the user ticked together to match against ONE verifikat ("Matcha mot
// verifikat"); linkSkattekontoRows caps a group at 50.
const SkattekontoGroupMatchSchema = z.object({
  transaction_ids: z.array(z.string().uuid()).min(2).max(50),
})

/**
 * Skatteverket integration extension.
 *
 * Enables filing momsdeklaration (VAT declaration) and arbetsgivardeklaration
 * (AGI), plus Skattekonto saldo sync. Users authenticate with BankID via the
 * `per` (e-legitimation) OAuth2 flow.
 *
 * Required environment variables:
 * - SKATTEVERKET_OAUTH2_CLIENT_ID
 * - SKATTEVERKET_OAUTH2_CLIENT_SECRET
 * - SKATTEVERKET_APIGW_CLIENT_ID
 * - SKATTEVERKET_APIGW_CLIENT_SECRET
 * - SKATTEVERKET_TOKEN_ENCRYPTION_KEY (openssl rand -base64 32; never reuse
 *   the test-env key in production)
 *
 * Optional:
 * - SKATTEVERKET_ENV                            : 'test' | 'production'.
 *                                                 Drives security-relevant
 *                                                 limits (AGI payload size:
 *                                                 100 MB test vs 300 MB prod).
 *                                                 Defaults to 'test' (stricter)
 *                                                 when unset or unrecognised.
 *                                                 MUST be set explicitly in
 *                                                 every deployment manifest.
 * - SKATTEVERKET_OAUTH_BASE_URL                 : defaults to test
 * - SKATTEVERKET_API_BASE_URL                   : momsdeklaration; defaults to test
 * - SKATTEVERKET_AGD_INLAMNING_API_BASE_URL     : AGI inlämning; defaults to test
 * - SKATTEVERKET_AGD_PERIOD_API_BASE_URL        : AGI period mgmt; defaults to test
 * - SKATTEVERKET_SKATTEKONTO_API_BASE_URL       : Skattekonto; defaults to test
 * - SKATTEVERKET_INKOMSTDEKLARATION_API_BASE_URL: Inkomstdeklaration 2-4; no
 *                                                 default: unset hides the
 *                                                 INK2/INK3 send path
 * - SKATTEVERKET_DISABLED=true                  : emergency kill switch
 *
 * ─── Production cutover checklist ─────────────────────────────────────────
 * Before flipping the env URLs to prod, the following has to land first
 * (most are external blockers):
 *
 *   1. Register a prod OAuth2 client in Skatteverket's developer portal
 *      (separate from the test client). Requires a signed integrationsavtal.
 *   2. Order APIGW prod credentials (separate ärende).
 *   3. Register the prod redirect URI:
 *      `${NEXT_PUBLIC_APP_URL}/api/extensions/ext/skatteverket/callback`.
 *   4. Request scopes: agd:skicka, agd:lasa, skattekonto:lasa, moms:skicka.
 *   5. Pass Skatteverket's godkännandetest (they validate a few real AGI
 *      submissions in their test tenant before granting prod access).
 *   6. Generate a fresh SKATTEVERKET_TOKEN_ENCRYPTION_KEY (rotate from test).
 *   7. Set the prod base URLs:
 *        SKATTEVERKET_API_BASE_URL=https://api.skatteverket.se/momsdeklaration/v1
 *        SKATTEVERKET_AGD_INLAMNING_API_BASE_URL=https://api.skatteverket.se/arbetsgivardeklaration/inlamning/v1
 *        SKATTEVERKET_AGD_PERIOD_API_BASE_URL=https://api.skatteverket.se/arbetsgivardeklaration/hanteraredovisningsperiod/v1
 *        SKATTEVERKET_SKATTEKONTO_API_BASE_URL=https://api.skatteverket.se/beskattning/skattekonto/v2
 *        SKATTEVERKET_OAUTH_BASE_URL=https://peroauth2.skatteverket.se/oauth2/v1/per
 *        (per-flow prod host, verified resolving; oauth2.skatteverket.se does not exist)
 *   8. Wire an observability provider (lib/observability has the sink but no
 *      adapter is registered yet) and verify it alerts on
 *      /api/extensions/ext/skatteverket/* 5xx.
 *   9. Verify 7-year retention of `agi_declarations.xml_content` +
 *      `kvittensnummer` (BFL 7 kap.).
 *  10. Run a single AGI end-to-end against test on a real client before
 *      switching that client over.
 *
 * ─── System auth (ombud + org certificate) cutover checklist ──────────────
 * The hybrid model's background-read credentials. All code ships behind
 * SKATTEVERKET_SYSTEM_AUTH_MODE=off; flipping to shadow/on requires:
 *
 *   1. DONE: Skatteverket's CCG docs. The org flow is "CCG sysorg": mTLS at
 *      the token endpoint (SKATTEVERKET_SYSTEM_AUTH_MECHANISM=mtls), the
 *      APIGW Client_Id/Client_Secret headers persist on resource calls,
 *      which need no client cert. Token URLs:
 *        test https://sysorgoauth2.test.skatteverket.se/oauth2/v1/sysorg/token
 *        prod https://sysorgoauth2.skatteverket.se/oauth2/v1/sysorg/token
 *      Two registrations exist: "valfritt certifikat" (client_id +
 *      client_secret in the form, any org cert on the handshake; the test
 *      application) and "utpekat certifikat" (client_id + the named cert,
 *      no secret). Set SKATTEVERKET_SYSTEM_CLIENT_SECRET only for the first.
 *   2. Organisationscertifikat from Expisoft (test + prod) for Accounted's
 *      org number, base64-wrapped into SKATTEVERKET_SYSTEM_CERT_PEM_B64 /
 *      _KEY_PEM_B64 (scripts/skv-cert-to-env.sh).
 *   3. Bilateral avtal per API for the org flow (skattekonto read,
 *      momsdeklaration ombud, obr) + APIGW subscriptions for the system
 *      client (SKATTEVERKET_SYSTEM_APIGW_CLIENT_ID / _SECRET).
 *   4. Set SKATTEVERKET_SYSTEM_OAUTH_TOKEN_URL, _CLIENT_ID, _CLIENT_SECRET
 *      (valfritt certifikat only), _AUTH_MECHANISM=mtls;
 *      SKATTEVERKET_OMBUD_ORG_NUMBER = Accounted's org number (shown to
 *      users in the grant instructions).
 *   5. DONE in test (2026-11-03, Expisoft test cert, application
 *      arcimtechnologyab_gnubok_1): token 200 for `ska momsdeklaration obr`,
 *      /roller and /ombud/autentisieratOmbud 200 (bare JSON arrays; the
 *      register needs Content-Type on GETs), a `skol` grant unlocks the
 *      skattekonto saldo read. Role codes are built in (OMBUD_ROLES in
 *      lib/ombud-client.ts: skol, momsdeklaration_ombud); the
 *      SKATTEVERKET_OMBUD_ROLL_* vars only override them. Before prod, run
 *      scripts/smoke-skv-ombud.ts against prod and check step 2 finds both
 *      codes. The read-service probes in grant-probe.ts stay as the
 *      fallback and still need their 403 bodies validated (shadow mode in
 *      the test environment first).
 *   6. Godkännandetest per API, then SKATTEVERKET_SYSTEM_AUTH_MODE=on in
 *      prod. User tokens remain the fallback indefinitely. The hourly ombud
 *      sync cron (/api/extensions/skatteverket/ombud/sync/cron) runs from
 *      shadow mode on: it only records grant state.
 *
 * The /status endpoint reports which environment is active so the UI can
 * surface a Testmiljö / Produktion badge.
 */

const SKV_WRITE_ROLES = new Set(['owner', 'admin', 'member'])

/** agi_declarations statuses that do not yet carry a filing receipt. */
const AGI_UNFILED_STATUSES: readonly string[] = ['pending_signature', 'generated', 'exported']

/**
 * What the person filing an AGI is told when Skatteverket's gateway refuses
 * the kvittens read for the whole installation (#2226). The filing itself is
 * unaffected (it is made and signed at Skatteverket), so the message says
 * where the receipt can be verified instead of how to fix an API subscription
 * they have no access to. The panel renders its own copy from the code; this
 * string is for API/MCP callers of the same route.
 */
const AGI_KVITTENS_UNAVAILABLE_MESSAGE =
  'Accounted kan just nu inte hämta kvittensen från Skatteverket. Inlämningen ' +
  'påverkas inte: kontrollera i Skatteverkets e-tjänst Arbetsgivardeklaration ' +
  'att perioden är signerad och inlämnad. Kvittensen kan hämtas hit senare.'

/**
 * Gate for routes that talk to Skatteverket's API: the sandbox, then the
 * paywall. A sandbox company speaks to no tax authority (403 sandbox_blocked).
 * The declaration FILE download is always free (manual filing is never
 * blocked); the direct API interaction (connect, validate, draft, lock,
 * submit, sync) is the paid convenience. Returns null when entitled, a 403
 * capability_blocked response otherwise. Unlock (DELETE /declaration/lock) is
 * deliberately NOT gated so a lapsed company can always recover a draft it
 * locked while entitled.
 */
async function requireSkvCapability(ctx: ExtensionContext): Promise<NextResponse | null> {
  if (await isSandboxCompanyOrThrow(ctx.supabase, ctx.companyId)) return sandboxBlockedResponse()
  return requireCapability(ctx.supabase, ctx.companyId, CAPABILITY.skatteverket)
}

const CONNECT_COMPANY_REFUSED_MESSAGE =
  'Länken gäller ett företag som du inte kan ansluta med det konto du är inloggad med. Logga in med rätt konto och öppna länken igen.'

/**
 * The company a BankID connect is for. A link that names one (company_id;
 * gnubok_connect_skatteverket adds the company the agent was asked about)
 * gets it; without one, the browser's active company as before. Binding
 * every connect to the active company stored a multi-company user's fresh
 * session on whichever company the browser had open, while the one the agent
 * asked about stayed expired (crm#1622). A named company passes the same
 * gates the dispatcher puts on the active one: a membership of the signed-in
 * user that the seat gate lets through, never a confined role's
 * (lib/auth/confined-role.ts).
 */
async function resolveConnectCompany(
  ctx: ExtensionContext,
  requested: string | null,
): Promise<{ ok: true; companyId: string } | { ok: false; status: number; message: string }> {
  if (requested === null || requested === ctx.companyId) return { ok: true, companyId: ctx.companyId }
  if (!isUuid(requested)) return { ok: false, status: 400, message: CONNECT_COMPANY_REFUSED_MESSAGE }
  const { data, error } = await ctx.supabase
    .from('company_members')
    .select('role')
    .eq('company_id', requested)
    .eq('user_id', ctx.userId)
    .maybeSingle()
  if (error) {
    log.error('connect company membership read failed', toError(error))
    return { ok: false, status: 500, message: 'Behörighetskontroll misslyckades.' }
  }
  const role = (data as { role?: string | null } | null)?.role ?? null
  if (!role || isConfinedRole(role) || !(await isMembershipActive(ctx.supabase, requested, role))) {
    return { ok: false, status: 403, message: CONNECT_COMPANY_REFUSED_MESSAGE }
  }
  return { ok: true, companyId: requested }
}

/** `path` with one more query parameter. */
function withQueryParam(path: string, key: string, value: string): string {
  return `${path}${path.includes('?') ? '&' : '?'}${key}=${encodeURIComponent(value)}`
}

// The pages the OAuth tab shows. Injection-safety invariants: the opener
// origin a page posts to is either deployment configuration
// (NEXT_PUBLIC_APP_URL) or a server-validated origin, never request input,
// and jsLiteral JSON-encodes and escapes `<` so embedded values cannot break
// out of the script context. The per-response CSP nonce below is defense in
// depth on top of that: even injected markup could never execute.
function jsLiteral(value: unknown): string {
  return JSON.stringify(value ?? '').replace(/</g, '\\u003c')
}

// CSP allows only the nonce-carrying inline script; everything else is
// blocked. The nonce is the proxy's for this request, so the script also runs
// under the proxy's CSP header (the only one a self-hosted `next start`
// delivers). Cache-Control: no-store because the callback URL carries a
// one-shot authorization code and must never be cached.
function responseHeaders(nonce: string): Record<string, string> {
  return {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Security-Policy':
      `default-src 'none'; script-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'`,
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
  }
}

/**
 * A failed step in the OAuth tab: the opener (the connect panel that opened
 * the tab) is told the reason and shows it, and the tab keeps it on screen
 * unless `closeTab`. A tab without an opener (a full-page flow) goes to
 * `fallbackUrl`, whose page shows the reason; location.replace drops this URL
 * from history.
 */
function oauthErrorPage(
  request: Request,
  reason: string,
  openerOrigin: string,
  fallbackUrl: string,
  options: { closeTab?: boolean } = {},
): Response {
  const nonce = requestCspNonce(request.headers)
  const html = renderPopupOutcomePage({
    title: 'Anslutningen misslyckades',
    message: reason,
    note: 'Du kan stänga det här fönstret.',
    cspNonce: nonce,
    script: `
    if (window.opener) {
      window.opener.postMessage({ type: 'skatteverket-oauth-error', reason: ${jsLiteral(reason)} }, ${jsLiteral(openerOrigin)});
      ${options.closeTab ? 'window.close();' : ''}
    } else {
      window.location.replace(${jsLiteral(fallbackUrl)});
    }
  `,
  })
  return new Response(html, {
    status: 200,
    headers: responseHeaders(nonce),
  })
}

/**
 * Whether this company may verify a grant or mint a deep link on its org
 * number (ombudClaimStanding in connection-store.ts). Returns the 409 to
 * send, or null when clear.
 */
async function ombudClaimRefusal(companyId: string, orgNumber: string): Promise<NextResponse | null> {
  const standing = await getOmbudClaimStanding(companyId, orgNumber)
  if (standing === 'clear') return null
  return errorResponseFromCode(
    standing === 'proven_twice' ? 'ORG_NUMBER_PROVEN_TWICE' : 'ORG_NUMBER_CONTESTED',
    log
  )
}

/** At most one register check a minute per company from a click (verify, or the appoint button's own check). */
const MANUAL_PROBE_INTERVAL_MS = 60_000

/** True when the company's last real probe ran inside MANUAL_PROBE_INTERVAL_MS. */
function probedRecently(connection: { lasombud_checked_at: string | null } | null): boolean {
  const last = connection?.lasombud_checked_at ?? null
  return last !== null && Date.now() - new Date(last).getTime() < MANUAL_PROBE_INTERVAL_MS
}

/**
 * Whether the check on return from signing must wait: the last real probe is
 * recent and no deep link was minted after it. The appoint button probes,
 * then mints the link, whose opt-in row stamps last_probe_at but not
 * lasombud_checked_at; a user who signs within that minute and comes back
 * must still get a check, not a 429.
 */
function verifyRateLimited(
  connection: { lasombud_checked_at: string | null; last_probe_at: string | null } | null,
): boolean {
  if (!connection?.lasombud_checked_at || !probedRecently(connection)) return false
  const linkMintedSince =
    connection.last_probe_at !== null &&
    new Date(connection.last_probe_at).getTime() > new Date(connection.lasombud_checked_at).getTime()
  return !linkMintedSince
}

/**
 * What minting the deep link came to: appointed already, nothing a link could
 * sign (only when asked to refuse it), a link, a contested org number, or a
 * link that could not be recorded.
 */
type OmbudDeepLinkMint =
  | { kind: 'appointed'; connection: NonNullable<Awaited<ReturnType<typeof checkBeforeLink>>> }
  | { kind: 'nothing_to_sign' }
  | { kind: 'link'; link: Awaited<ReturnType<typeof createUtseOmbudDeepLink>> }
  | { kind: 'refused'; code: 'ORG_NUMBER_PROVEN_TWICE' | 'ORG_NUMBER_CONTESTED' }
  | { kind: 'opt_in_failed' }

/**
 * The deep link into Skatteverket's e-service with the app pre-filled as
 * ombud, for a caller that has passed the company's gates (the deeplink
 * route, or the client connect link acting as the person who sent it). Asks
 * the register first: a company that already appointed the app with every
 * behörighet gets no link. Minting records the company's opt-in (a pending
 * row), so the hourly ombud sync picks the signed grant up. Ombudshantering
 * errors are thrown, as the route's catch reads them.
 *
 * `refuseNothingToSign`: a person in the app counts a grant signed before the
 * opt-in by connecting with BankID, so for them a link Skatteverket cannot
 * sign (ombudNothingToSign) is refused with that way out. The client connect
 * link still hands it out: its signer is outside the app.
 */
async function mintOmbudDeepLink(
  companyId: string,
  userId: string,
  orgNumber: string,
): Promise<Exclude<OmbudDeepLinkMint, { kind: 'nothing_to_sign' }>>
async function mintOmbudDeepLink(
  companyId: string,
  userId: string,
  orgNumber: string,
  opts: { refuseNothingToSign: true },
): Promise<OmbudDeepLinkMint>
async function mintOmbudDeepLink(
  companyId: string,
  userId: string,
  orgNumber: string,
  opts: { refuseNothingToSign?: boolean } = {},
): Promise<OmbudDeepLinkMint> {
  const standing = await getOmbudClaimStanding(companyId, orgNumber)
  if (standing !== 'clear') return { kind: 'refused', code: standing === 'proven_twice' ? 'ORG_NUMBER_PROVEN_TWICE' : 'ORG_NUMBER_CONTESTED' }

  // Already appointed with every behörighet: nothing to sign, so no link. A
  // partial or missing grant gets the link for both roles.
  const checked = await checkBeforeLink(companyId, orgNumber, userId)
  if (checked?.status === 'verified') return { kind: 'appointed', connection: checked }
  if (opts.refuseNothingToSign && checked && ombudNothingToSign(checked)) {
    // The skattekonto already counts (after a BankID connect) and momsombud was
    // signed before the opt-in: the background reads run, so the button says
    // Klart, as the check on return from the link does (ombudCheckOutcome).
    // A counted momsombud alone does not: the skattekonto still needs BankID.
    return ombudCheckOutcome(checked) === 'granted'
      ? { kind: 'appointed', connection: checked }
      : { kind: 'nothing_to_sign' }
  }

  const link = await createUtseOmbudDeepLink(orgNumber, { companyId, userId }, OMBUD_ROLE_KEYS)
  // Minting the link is the tenant's opt-in, also after a Koppla från: record
  // a pending row (no grant state yet) so the hourly ombud sync, which only
  // ever touches existing rows, picks the signed grant up on its own. A grant
  // Skatteverket withdrew is awaited again from here on.
  const optIn = await recordProbeResult({
    companyId,
    environment: currentSkvEnvironment(),
    orgNumber,
    createdBy: userId,
    error: null,
    reopened: true,
    optIn: true,
  })
  if (!optIn) {
    // Handing out the link without the row would let the company sign at
    // Skatteverket and never be picked up by the sync.
    log.error('deep link minted but opt-in row could not be stored', { companyId })
    return { kind: 'opt_in_failed' }
  }
  return { kind: 'link', link }
}

/**
 * The gates the deeplink and verify routes put on a session, asked for a
 * company and a person without one (the client connect link): no sandbox, the
 * Skatteverket capability, a write role of the person in the company, system
 * auth on, and the org number. Answers the formatted org number or a refusal.
 */
async function ombudGatesFor(
  service: SupabaseClient,
  companyId: string,
  userId: string,
): Promise<{ ok: true; orgNumber: string } | { ok: false; code: OmbudLinkRefusalCode }> {
  if (await isSandboxCompanyOrThrow(service, companyId)) return { ok: false, code: 'NOT_AVAILABLE' }
  const blocked = await requireCapability(service, companyId, CAPABILITY.skatteverket)
  if (blocked) return { ok: false, code: 'NOT_AVAILABLE' }
  const { data: member, error: memberError } = await service
    .from('company_members')
    .select('role')
    .eq('company_id', companyId)
    .eq('user_id', userId)
    .maybeSingle()
  // An unread membership is no refusal of the person: both callers answer it as unavailable.
  if (memberError) throw dbError(memberError, 'company_members read failed')
  const role = (member as { role?: string } | null)?.role
  if (!role || !SKV_WRITE_ROLES.has(role)) return { ok: false, code: 'NOT_AVAILABLE' }
  if (getSystemAuthMode() === 'off' || !isSystemAuthConfigured()) return { ok: false, code: 'NOT_AVAILABLE' }
  const { data: settings, error: settingsError } = await service
    .from('company_settings')
    .select('org_number, entity_type')
    .eq('company_id', companyId)
    .maybeSingle()
  // An unread row is not a missing org number.
  if (settingsError) throw dbError(settingsError, 'company_settings read failed')
  const row = settings as { org_number?: string | null; entity_type?: string | null } | null
  if (!row?.org_number) return { ok: false, code: 'SKV_ORG_NUMBER_MISSING' }
  return { ok: true, orgNumber: formatRedovisare(row.org_number, parseEntityType(row.entity_type ?? null)) }
}

/** The client connect link's door to the deep link (contract: lib/skatteverket/ombud-link.ts). */
const ombudLinkForCompany: OmbudLinkServices['ombudLinkForCompany'] = async ({ service, companyId, userId }) => {
  try {
    const gates = await ombudGatesFor(service, companyId, userId)
    if (!gates.ok) return { ok: false, code: gates.code }
    const minted = await mintOmbudDeepLink(companyId, userId, gates.orgNumber)
    if (minted.kind === 'refused') return { ok: false, code: minted.code }
    if (minted.kind === 'opt_in_failed') return { ok: false, code: 'SKATTEVERKET_OMBUD_UNAVAILABLE' }
    if (minted.kind === 'appointed') return { ok: true, data: { alreadyAppointed: true } }
    return { ok: true, data: { alreadyAppointed: false, url: minted.link.djuplank, expiresOn: minted.link.expiresOn ?? null } }
  } catch (err) {
    log.warn('ombud deep link for the client link failed', { companyId, error: err instanceof Error ? err.message : String(err) })
    return { ok: false, code: 'SKATTEVERKET_OMBUD_UNAVAILABLE' }
  }
}

/**
 * The client connect link's check on return from Skatteverket: the same
 * register probe as the verify route, at most once a minute per company
 * (verifyRateLimited); inside that minute the stored state answers.
 */
const checkOmbudForCompany: OmbudLinkServices['checkOmbudForCompany'] = async ({ service, companyId, userId }) => {
  try {
    const gates = await ombudGatesFor(service, companyId, userId)
    if (!gates.ok) return { ok: false, code: gates.code }
    const existing = await getConnection(companyId, currentSkvEnvironment())
    if (verifyRateLimited(existing)) return { ok: true, data: ombudAppointment(existing) }
    const standing = await getOmbudClaimStanding(companyId, gates.orgNumber)
    if (standing !== 'clear') return { ok: false, code: standing === 'proven_twice' ? 'ORG_NUMBER_PROVEN_TWICE' : 'ORG_NUMBER_CONTESTED' }
    const result = await probeCompanyGrants(companyId, gates.orgNumber, userId)
    return { ok: true, data: ombudAppointment(result.connection) }
  } catch (err) {
    log.warn('ombud check for the client link failed', { companyId, error: err instanceof Error ? err.message : String(err) })
    return { ok: false, code: 'SKATTEVERKET_OMBUD_UNAVAILABLE' }
  }
}

/**
 * The company's connection row as the register sees it now, so the appoint
 * button can say Klart instead of sending the user to Skatteverket to sign
 * what is already there: a grant the register listed since the last hourly
 * sync, or one signed directly at Skatteverket on or after the opt-in day,
 * or earlier with BankID proof. The same probe the verify route runs
 * (grantCountsFor; a company with no row opts in today), skipped for a row
 * probed within the last minute, whose answer is still fresh. A check that
 * fails answers null: the deep link is then handed out as before.
 */
async function checkBeforeLink(companyId: string, orgNumber: string, userId: string) {
  try {
    const stored = await getConnection(companyId, currentSkvEnvironment())
    return stored && stored.org_number === orgNumber && probedRecently(stored)
      ? stored
      : (await probeCompanyGrants(companyId, orgNumber, userId)).connection
  } catch (err) {
    log.warn('ombud pre-check before the deep link failed; handing out the link', {
      companyId,
      error: err instanceof Error ? err.message : String(err),
    })
    return null
  }
}

/**
 * Resolve auth for a company-scoped READ triggered from the UI: the caller's
 * own token if they connected, otherwise any active token another member of
 * the company connected (see resolve-auth.ts, #1673). Membership is the only
 * gate: ctx.companyId is resolved from the caller's own memberships and the
 * token table's SELECT policy is company-scoped, so this can never reach
 * another company's row.
 */
function resolveCompanyReadAuth(ctx: ExtensionContext) {
  return resolveReadAuth(ctx.supabase, ctx.companyId, { requires: 'lasombud', userId: ctx.userId })
}

/**
 * The 401 a read route answers when no usable company token exists.
 * NOT_CONNECTED keeps the "inte anslutet" empty state (no row at all);
 * SESSION_EXPIRED mirrors what the token refresh would have thrown for a row
 * already flagged needs_reconsent, so the UI shows its reconnect prompt
 * instead of pretending the company never connected.
 */
function readAuthFailureResponse(reason: 'no_token' | 'needs_reconsent'): NextResponse {
  if (reason === 'needs_reconsent') {
    return NextResponse.json(
      {
        error:
          'Anslutningen till Skatteverket har gått ut. Skatteverkets inloggning räcker i ungefär tio timmar, så det här är normalt. Anslut igen med BankID.',
        code: 'SESSION_EXPIRED',
      },
      { status: 401 },
    )
  }
  return NextResponse.json(
    { error: 'Inte ansluten till Skatteverket.', code: 'NOT_CONNECTED' },
    { status: 401 },
  )
}

/**
 * What every income tax route answers while the Inkomstdeklaration 2-4 API is
 * off for the company (incomeTaxApiAvailable): nothing to find, as if the
 * route did not exist, so the path stays hidden until it is switched on.
 */
function incomeTaxApiOffResponse(): NextResponse {
  return NextResponse.json(
    { error: 'Inkomstdeklaration via Skatteverkets API är inte påslagen här.', code: 'INCOME_TAX_API_OFF' },
    { status: 404 },
  )
}

const INCOME_TAX_FORM_NOT_TAKEN_SV =
  'Skatteverkets API för Inkomstdeklaration 2-4 tar emot aktiebolags och föreningars deklarationer (INK2 och ' +
  'INK3). Företagets inkomstdeklaration lämnas på annat sätt.'

/**
 * The räkenskapsår an income tax route is about, as the API names it: its last
 * day (raTom, "den sista dagen för det aktuella räkenskapsåret",
 * Tjänstebeskrivning Inkomstdeklaration 2-4 v1.04 avsnitt 4.1), the return
 * the company's legal form files and the company's 16NNNNNNNNNN identity.
 * Answers, as the route's refusal, a year the company does not have (404) and
 * a form whose return the API does not take (422: an enskild firma's NE goes
 * with Inkomstdeklaration 1). A company without an organisationsnummer throws
 * SKV_ORG_NUMBER_MISSING (resolveRedovisare), which handleSkvError answers.
 */
async function readIncomeTaxYear(
  ctx: ExtensionContext,
  fiscalPeriodId: string,
): Promise<
  | { ok: true; raTom: string; form: 'INK2' | 'INK3'; idPers: string }
  | { ok: false; response: NextResponse }
> {
  const { data, error } = await ctx.supabase
    .from('fiscal_periods')
    .select('period_end')
    .eq('id', fiscalPeriodId)
    .eq('company_id', ctx.companyId)
    .maybeSingle()
  if (error) throw new Error(`fiscal period read failed: ${error.message}`)
  const periodEnd = (data as { period_end?: unknown } | null)?.period_end
  if (typeof periodEnd !== 'string') {
    const entry = getErrorEntry('FISCAL_PERIOD_NOT_FOUND')!
    return {
      ok: false,
      response: NextResponse.json({ error: entry.message_sv, code: 'FISCAL_PERIOD_NOT_FOUND' }, { status: entry.httpStatus }),
    }
  }

  const form = filesIncomeReturn(await resolveCompanyEntityType(ctx.supabase, ctx.companyId))
  const idPers = form === 'INK2' || form === 'INK3' ? await resolveRedovisare(ctx.supabase, ctx.companyId) : null
  if ((form !== 'INK2' && form !== 'INK3') || idPers === null || !isIncomeTaxIdentity(idPers)) {
    return {
      ok: false,
      response: NextResponse.json(
        { error: INCOME_TAX_FORM_NOT_TAKEN_SV, code: 'INCOME_TAX_FORM_NOT_SUPPORTED' },
        { status: 422 },
      ),
    }
  }
  return { ok: true, raTom: periodEnd.slice(0, 10), form, idPers }
}

const IncomeTaxUploadSchema = z.object({
  fiscal_period_id: z.string().uuid(),
  /** What the person has confirmed: the 409's `confirm`, sent back as it was asked. */
  confirmed: z
    .object({
      filed: z.enum(FILED_QUESTIONS).nullable(),
      warnings: z.array(z.string()),
    })
    .optional(),
})

const INCOME_TAX_FILED_SV: Record<FiledQuestion, string> = {
  // "Finns det flera underskrivna deklarationer gäller den sist inkomna"
  // (Skatteverket, Teknisk information om filöverföring).
  filed:
    'Skatteverket har redan tagit emot en underskriven deklaration för räkenskapsåret. Skrivs ett nytt underlag ' +
    'under gäller den deklaration som kom in sist.',
  // "En deklaration som kommer in till Skatteverket efter att
  // slutskattebeskedsuttag har skett ses som en begäran om omprövning"
  // (Tjänstebeskrivning Inkomstdeklaration 2-4 v1.04, 2.3).
  final_tax:
    'Skatteverket har redan fastställt slutlig skatt för räkenskapsåret. En deklaration som kommer in nu ses som ' +
    'en begäran om omprövning.',
  unread:
    'Statusen kunde inte hämtas från Skatteverket, så det är oklart om en deklaration redan är inlämnad för ' +
    'räkenskapsåret. Är den det, och ett nytt underlag skrivs under, gäller den deklaration som kom in sist.',
}

/**
 * The 409 that asks before the return is sent. `confirm` is what the person
 * answers to, and what the next request sends back as `confirmed`; `error`
 * says the same in one text.
 */
function incomeTaxQuestionsResponse(confirm: IncomeTaxSendQuestions): NextResponse {
  return NextResponse.json(
    {
      error: [
        ...(confirm.filed ? [INCOME_TAX_FILED_SV[confirm.filed]] : []),
        ...(confirm.warnings.length > 0 ? ['Deklarationen har varningar:', ...confirm.warnings] : []),
        'Bekräfta att du vill skicka den.',
      ].join(' '),
      code: 'INCOME_TAX_CONFIRMATION_NEEDED',
      confirm,
    },
    { status: 409 },
  )
}

/** A return that is not ready to send: nothing the person can confirm away. */
function incomeTaxNotReadyResponse(reason: string): NextResponse {
  return NextResponse.json({ error: reason, code: 'INCOME_TAX_NOT_READY' }, { status: 422 })
}

const INCOME_TAX_CONTACT_MISSING_SV =
  'Skatteverket behöver namnet och e-postadressen på den som lämnar in underlaget. Fyll i ditt namn under ' +
  'Inställningar → Ditt konto och försök igen.'

/**
 * The contact person the upload names: the person sending it, "För och
 * efternamn på den som lämnar in deklarationen" and "E-post till den som
 * lämnat in deklarationen" (Tjänstebeskrivning Inkomstdeklaration 2-4 v1.04,
 * 4.1). Null when the profile lacks either, or the name is longer than the
 * 250 characters the field takes.
 */
async function readFilerContact(ctx: ExtensionContext): Promise<{ name: string; email: string } | null> {
  const { data, error } = await ctx.supabase.from('profiles').select('full_name, email').eq('id', ctx.userId).maybeSingle()
  if (error) throw new Error(`profile read failed: ${error.message}`)
  const profile = data as { full_name?: string | null; email?: string | null } | null
  const name = profile?.full_name?.trim()
  const email = profile?.email?.trim()
  return name && email && name.length <= 250 ? { name, email } : null
}

/** The year as the upload service takes it, from readIncomeTaxYear's answer. */
function incomeTaxYearOf(
  year: { raTom: string; form: 'INK2' | 'INK3'; idPers: string },
  fiscalPeriodId: string,
): IncomeTaxYear {
  return { fiscalPeriodId, raTom: year.raTom, form: year.form, idPers: year.idPers }
}

/** An upload attempt as the declaration page shows it, with what Skatteverket has received since. */
function incomeTaxAttemptView({ submission: row, earlierAt }: IncomeTaxAttempt, stored: StoredIncomeTaxStatus | null) {
  const saved = row.outcome === 'saved'
  return {
    outcome: row.outcome,
    /** Skatteverket's answer does not say whether it was saved. */
    unclear: !saved && MAY_BE_SAVED.includes(row.outcome),
    createdAt: row.created_at,
    signingUrl: row.signing_url,
    errors: row.skv_errors,
    opensOn: row.opens_on,
    state: savedUnderlagState({ sentAt: row.created_at, saved, earlierAt }, stored),
  }
}

type IncomeTaxAttemptView = ReturnType<typeof incomeTaxAttemptView>

/**
 * The year's uploads for the page (IncomeTaxAttempts), for each whether
 * Skatteverket has received the year's return since, as far as its last status
 * tells, and whether the figures have changed since the saved one was built
 * (its XBRL's sha256 against today's). `stale` is null when nothing is saved
 * or today's underlag cannot be built, since then nothing tells. `refused`
 * holds the reasons when today's figures are refused: that alone does not say
 * they changed, as the rules that refuse them may be what changed. Figures
 * that cannot be read (an unfinished SIE import) leave both null, and the page
 * says nothing about it.
 */
async function incomeTaxUploadOverview(
  ctx: ExtensionContext,
  year: IncomeTaxYear,
  stored: StoredIncomeTaxStatus | null,
): Promise<Record<keyof IncomeTaxAttempts, IncomeTaxAttemptView | null> & { stale: boolean | null; refused: string[] | null }> {
  const { latest, latestSaved, latestUnclear } = await latestIncomeTaxSubmissions(ctx.supabase, ctx.companyId, year)
  let stale: boolean | null = null
  let refused: string[] | null = null
  if (latestSaved) {
    try {
      stale = xbrlSha256((await buildIncomeTaxUnderlag(ctx, year)).xbrl) !== latestSaved.submission.xbrl_sha256
    } catch (err) {
      if (err instanceof IncomeTaxXbrlRefusedError) refused = err.reasons
      else {
        log.info('income tax underlag not built for the stale check', {
          companyId: ctx.companyId,
          error: err instanceof Error ? err.message : String(err),
        })
      }
    }
  }
  const view = (attempt: IncomeTaxAttempt | null) => (attempt ? incomeTaxAttemptView(attempt, stored) : null)
  return { latest: view(latest), latestSaved: view(latestSaved), latestUnclear: view(latestUnclear), stale, refused }
}

/**
 * The route's answer to an upload: 200 with the deep link when the underlag
 * was saved, otherwise Skatteverket's answer worded (whether anything was
 * saved, and why) with the status that fits it.
 */
function incomeTaxUploadResponse(result: IncomeTaxUploadResult): NextResponse {
  switch (result.kind) {
    case 'saved':
      return NextResponse.json({
        data: { outcome: 'saved', signingUrl: result.signingUrl, mottaget: result.mottaget, savedAt: new Date().toISOString() },
      })
    case 'refused':
      return NextResponse.json(
        { error: result.messageSv, code: 'INCOME_TAX_UNDERLAG_REFUSED', outcome: result.kind, errors: result.errors },
        { status: 422 },
      )
    case 'not_found':
      return NextResponse.json(
        { error: result.messageSv, code: 'INCOME_TAX_YEAR_UNKNOWN_AT_SKATTEVERKET', outcome: result.kind },
        { status: 422 },
      )
    case 'not_open':
      return NextResponse.json(
        { error: result.messageSv, code: 'INCOME_TAX_PERIOD_NOT_OPEN', outcome: result.kind, opensOn: result.opensOn },
        { status: 409 },
      )
    case 'request_refused':
    case 'skv_failing':
      return NextResponse.json(
        { error: result.messageSv, code: 'SKATTEVERKET_API_ERROR', outcome: result.kind },
        { status: 502 },
      )
    case 'unknown': {
      // No answer at all: the registry's code, status and retryable flag.
      const answer = skvUnavailableAnswer()
      return NextResponse.json({ error: result.messageSv, code: answer.code, outcome: result.kind }, { status: answer.httpStatus })
    }
  }
}

/** Track H1's refusals of the figures, as the route's 422; null for anything else. */
function incomeTaxXbrlRefusal(err: unknown): NextResponse | null {
  if (err instanceof IncomeTaxXbrlRefusedError) {
    return NextResponse.json(
      { error: `Underlaget till Skatteverket kan inte skapas. ${err.reasons.join(' ')}`, code: err.code, reasons: err.reasons },
      { status: 422 },
    )
  }
  if (err instanceof IncomeTaxXbrlPeriodNotSupportedError) {
    return NextResponse.json({ error: err.message, code: err.code }, { status: 422 })
  }
  return null
}

/**
 * RBAC check for every route that acts at Skatteverket for the company
 * (VAT utkast, lås, submit; AGI underlag, spara, lås, granskningsunderlag;
 * the ombud system connection). Ctx presence alone (set by middleware) only
 * confirms the user is signed in and has a resolved company; it does NOT
 * prove they are entitled to file for that company. Viewers must be blocked,
 * and here the route is the only gate: the effect lands at Skatteverket, so
 * RLS (current_user_can_write) never sees it. write-role-gate.test.ts derives
 * the gated set from the registered routes.
 *
 * Returns null on success, a NextResponse on failure.
 */
async function requireSkvWriteRole(ctx: ExtensionContext): Promise<NextResponse | null> {
  const { data, error } = await ctx.supabase
    .from('company_members')
    .select('role')
    .eq('company_id', ctx.companyId)
    .eq('user_id', ctx.userId)
    .maybeSingle()

  if (error) {
    log.error('write role read failed', toError(error))
    return NextResponse.json(
      { error: 'Behörighetskontroll misslyckades.' },
      { status: 500 },
    )
  }
  if (!data?.role || !SKV_WRITE_ROLES.has(data.role as string)) {
    return NextResponse.json(
      { error: 'Otillräcklig behörighet för att lämna uppgifter till Skatteverket för det här företaget.' },
      { status: 403 },
    )
  }
  return null
}

/** The response a helper of a route ends it with, where it could not go on. */
type Answered = { answer: NextResponse }

/**
 * What the deep link and the mailing of it ask of the signed-in person and
 * their active company: no sandbox, the Skatteverket capability, a write
 * role, system auth on, and an org number, given as Skatteverket writes it.
 */
async function ombudLinkCompany(ctx: ExtensionContext): Promise<{ orgNumber: string } | Answered> {
  const blocked = (await requireSkvCapability(ctx)) ?? (await requireSkvWriteRole(ctx))
  if (blocked) return { answer: blocked }

  if (getSystemAuthMode() === 'off' || !isSystemAuthConfigured()) {
    return {
      answer: NextResponse.json(
        { error: 'Systemanslutningen är inte aktiverad i den här installationen.' },
        { status: 503 }
      ),
    }
  }

  const { data: settings, error: settingsError } = await ctx.supabase
    .from('company_settings')
    .select('org_number, entity_type')
    .eq('company_id', ctx.companyId)
    .maybeSingle()
  // An unread row is not a missing number.
  if (settingsError) return { answer: handleSkvError(dbError(settingsError, 'company_settings read failed')) }
  // No number: the refusal every Skatteverket door gives for it, with
  // where it is filled in (SKV_ORG_NUMBER_MISSING).
  if (!settings?.org_number) return { answer: handleSkvError(orgNumberMissingRefusal()) }
  try {
    return { orgNumber: formatRedovisare(settings.org_number as string, parseEntityType(settings.entity_type)) }
  } catch (err) {
    return { answer: handleSkvError(err) }
  }
}

/** A new deep link for the signed-in person's company, or the answer when there is none to hand out. */
async function newOmbudLink(ctx: ExtensionContext, orgNumber: string): Promise<{ link: UtseOmbudDeepLink } | Answered> {
  try {
    const minted = await mintOmbudDeepLink(ctx.companyId, ctx.userId, orgNumber, { refuseNothingToSign: true })
    if (minted.kind === 'refused') return { answer: errorResponseFromCode(minted.code, log) }
    // Every behörighet already stands at Skatteverket: a link would only
    // loop the person back, so the answer says what counts it instead.
    if (minted.kind === 'nothing_to_sign') return { answer: errorResponseFromCode('SKV_OMBUD_NOTHING_TO_SIGN', log) }
    if (minted.kind === 'appointed') {
      return { answer: NextResponse.json({ data: { already_appointed: true, connection: minted.connection } }) }
    }
    if (minted.kind === 'opt_in_failed') {
      return {
        answer: NextResponse.json(
          { error: 'Anslutningen kunde inte sparas. Försök igen.' },
          { status: 500 }
        ),
      }
    }
    return { link: minted.link }
  } catch (err) {
    if (err instanceof OmbudApiError) {
      log.warn('ombud deep link failed', { companyId: ctx.companyId, code: err.code, message: err.message })
    }
    // Ombudshantering itself unreachable: the person hears that it is
    // Skatteverket's service and to try again in a while, not the
    // upstream text (that stays in the log).
    if (ombudServiceDown(err)) {
      return {
        answer: errorResponseFromCode('SKATTEVERKET_OMBUD_UNAVAILABLE', log, {
          requestId: ctx.requestId,
          reason: err instanceof Error ? err.message : undefined,
        }),
      }
    }
    if (err instanceof OmbudApiError) {
      return { answer: NextResponse.json({ error: err.message, code: err.code }, { status: 502 }) }
    }
    return { answer: handleSkvError(err) }
  }
}

/** The link as the deep link route and the mail route hand it out. */
function ombudLinkFields(link: UtseOmbudDeepLink) {
  return { djuplank: link.djuplank, roller: link.roller, expires_on: link.expiresOn }
}

/** One address, and nothing else of the mail. */
const OmbudLinkMailSchema = z.object({ email: z.string().trim().toLowerCase().max(254).email() })
const NOT_AN_ADDRESS = { message_sv: 'Ange en giltig mejladress.', message_en: 'Enter a valid email address.' }

/**
 * What mailing the link and showing the mail both ask first: the deep link's
 * own gates, a paid plan, one address, and a sender the mail can name.
 */
async function readOmbudLinkMail(
  request: Request,
  ctx: ExtensionContext,
): Promise<{ orgNumber: string; service: SupabaseClient; mail: OmbudLinkMail; draft: OmbudLinkMailDraft } | Answered> {
  const company = await ombudLinkCompany(ctx)
  if ('answer' in company) return company
  try {
    // Anyone can start a trial, for a company that is not theirs, and this
    // mail reaches strangers in our name: a trial copies its link.
    if (!(await hasCapabilityOrThrow(ctx.supabase, ctx.companyId, CAPABILITY.skatteverket, { excludeTrial: true }))) {
      return { answer: errorResponseFromCode('OMBUD_LINK_MAIL_TRIAL', log) }
    }
    const body = OmbudLinkMailSchema.safeParse(await request.json().catch(() => null))
    if (!body.success) {
      return { answer: errorResponseFromCode('VALIDATION_ERROR', log, { details: { issues: [NOT_AN_ADDRESS] } }) }
    }
    const service = createServiceClientNoCookies()
    const mail = { companyId: ctx.companyId, userId: ctx.userId, email: body.data.email }
    const draft = await draftOmbudLinkMail(service, mail, company.orgNumber)
    if (!draft) return { answer: errorResponseFromCode('OMBUD_LINK_MAIL_NO_ADDRESS', log) }
    return { orgNumber: company.orgNumber, service, mail, draft }
  } catch (err) {
    return notMailed(err, ctx)
  }
}

/** A read that failed before anything was made or sent: said as that, so the dialog does not wonder whether the mail went. */
function notMailed(err: unknown, ctx: ExtensionContext): Answered {
  return { answer: errorResponse(err, log, { requestId: ctx.requestId }) }
}

/**
 * Base URL for the OAuth redirect_uri registered with Skatteverket in
 * Utvecklarportalen. Registration changes there are slow, so after the
 * user-facing app moved to app.accounted.se the redirect_uri stays pinned
 * to the legacy domain via NEXT_PUBLIC_SKV_OAUTH_BASE_URL (hosted value:
 * https://app.gnubok.se). Self-hosted deployments leave it unset and the
 * regular app URL is used.
 */
function getSkvOauthBaseUrl(): string {
  return (
    process.env.NEXT_PUBLIC_SKV_OAUTH_BASE_URL ||
    process.env.NEXT_PUBLIC_APP_URL ||
    'http://localhost:3000'
  )
}

export const skatteverketExtension: Extension = {
  id: 'skatteverket',
  name: 'Koppling till Skatteverket',
  version: '1.0.0',

  apiRoutes: [
    // ── OAuth: Start authorization ──────────────────────────────────
    // Builds the Skatteverket OAuth2 authorize URL and redirects the user
    // to BankID login. The flow is recorded as one oauth_flows row keyed by
    // the state (lib/auth/oauth-flows.ts): who started it, on which origin,
    // and what the token exchange must repeat.
    {
      method: 'GET',
      path: '/authorize',
      handler: async (request: Request, ctx: ExtensionContext) => {
        // Optional: where to send the user after the BankID round-trip.
        // Allowlisted to internal in-app paths to avoid open-redirect abuse.
        const url = new URL(request.url)
        const requestedReturn = url.searchParams.get('return_to')
        let returnTo =
          requestedReturn && requestedReturn.startsWith('/') && !requestedReturn.startsWith('//')
            ? requestedReturn
            : null

        // The origin the user is on (app or a validated white-label brand
        // domain). The callback finishes the flow there: that is where the
        // opener tab lives and where the session cookies are.
        const origin = await resolveOAuthOrigin(request)

        const requestedCompany = url.searchParams.get('company_id')
        const target = await resolveConnectCompany(ctx, requestedCompany)
        if (!target.ok) {
          // A link opened in a browser: back to the page it would have
          // landed on, which shows the reason, when there is one.
          return returnTo
            ? NextResponse.redirect(`${origin}${withQueryParam(returnTo, 'skv_error', target.message)}`)
            : NextResponse.json({ error: target.message }, { status: target.status })
        }
        const companyId = target.companyId
        // The landing page names the company the session was stored for, so
        // a browser working in another company is told rather than left to
        // show that company's (unchanged) state. The active company is never
        // switched here.
        if (requestedCompany !== null) {
          returnTo = withQueryParam(returnTo ?? '/settings/skatteverket', 'skv_company', companyId)
        }

        const blocked = await requireSkvCapability({ ...ctx, companyId })
        if (blocked && returnTo) {
          // Said where they came from, like the connector's refusal below.
          const { error: message } = (await blocked.json()) as { error: string }
          return oauthErrorPage(request, message, origin, `${origin}${withQueryParam(returnTo, 'skv_error', message)}`)
        }
        if (blocked) return blocked

        const state = newSkvOAuthState()
        let redirectUri = `${getSkvOauthBaseUrl()}/api/extensions/ext/skatteverket/callback`

        // Generate PKCE pair: verifier persisted server-side, challenge sent
        // to SKV. Some SKV per-flow client configurations issue revoked-on-use
        // tokens unless PKCE is present, so we always send it.
        const pkce = generatePkcePair()

        // Connector mode (self-host with a connector key and no own SKV
        // client): the broker builds the authorize URL against Arcim's
        // registered SKV client and OUR hosted redirect_uri; the hosted
        // callback bounces the browser back to THIS instance's /callback with
        // the code. The broker's redirect_uri replaces the local one (the
        // token exchange must repeat the redirect_uri SKV saw), and the
        // broker's signed connector_state is persisted for that exchange.
        const connector = skatteverketConnectorMode()
        let authorizeUrl: string
        let connectorState: string | null = null
        if (connector) {
          // The company the login is for, as its ten-digit key: a key held to
          // a company list gets a login for that company only. A company
          // with no number sends none, and the service says so
          // (CONNECTOR_ORG_NUMBER_REQUIRED). Read outside the try below: a
          // failed read is a fault of its own, never "the company has no
          // number" and never a connector fault.
          const orgNumber = orgNumberKey(await readCompanyOrgNumber(ctx.supabase, companyId))
          try {
            const started = await startConnectorAuthorization(connector, {
              companyRef: companyId,
              orgNumber,
              returnUrl: redirectUri,
              state,
              codeChallenge: pkce.challenge,
            })
            redirectUri = started.redirectUri
            connectorState = started.connectorState
            authorizeUrl = started.authorizeUrl
          } catch (err) {
            // The key does not cover the company (it covers no more, or the
            // company is not on its list), or the company's day or the key's
            // period is over: a reason the person can act on, not a fault
            // here, so it is said where they came from. The connect panels
            // open this route in a new tab and wait for the tab's message,
            // which the callback's error page also sends; a page that
            // navigated here itself gets the reason as skv_error.
            const refusal = actionableAuthorizationRefusal(err)
            if (refusal) {
              const message = getErrorEntry(refusal)?.message_sv
              if (returnTo && message) {
                log.warn('connector refused the Skatteverket login', { companyId, code: refusal })
                return oauthErrorPage(request, message, origin, `${origin}${withQueryParam(returnTo, 'skv_error', message)}`)
              }
              return errorResponseFromCode(refusal, log)
            }
            log.error('connector authorize-url failed', err as Error, { companyId })
            return NextResponse.json(
              {
                error:
                  'Kunde inte starta anslutningen till Skatteverket. ' +
                  'Kontrollera GNUBOK_CONNECTOR_KEY och anslutningsläget på /api/connector/status.',
              },
              { status: 502 },
            )
          }
        } else {
          authorizeUrl = buildAuthorizeUrl(redirectUri, state, {
            codeChallenge: pkce.challenge,
          })
        }

        const { createServiceClient } = await import('@/lib/supabase/server')
        const db = createServiceClient()
        // Expired rows go here rather than in a cron: the set is tiny and
        // every connect attempt is a fine moment to sweep it. Best-effort.
        try {
          await purgeExpiredOAuthFlows(db)
        } catch (err) {
          log.warn('oauth flow purge failed', { error: (err as Error).message })
        }
        await createOAuthFlow(db, {
          id: state,
          kind: 'skatteverket',
          companyId,
          userId: ctx.userId,
          origin,
          redirectUri,
          codeVerifier: pkce.verifier,
          connectorState,
          returnTo,
        })

        return NextResponse.redirect(authorizeUrl)
      },
    },

    // ── OAuth: Callback ─────────────────────────────────────────────
    // Receives the auth code from Skatteverket after BankID login.
    // Exchanges code for tokens immediately (5-minute code expiry).
    // skipAuth: true; browser redirect from Skatteverket. The flow is
    // resolved from the oauth_flows row the state names, and the completion
    // is bound to that row's user via the session on the initiating origin.
    {
      method: 'GET',
      path: '/callback',
      skipAuth: true,
      handler: async (request: Request) => {
        const appUrl = process.env.NEXT_PUBLIC_APP_URL || 'http://localhost:3000'
        const url = new URL(request.url)
        let code = url.searchParams.get('code')
        const state = url.searchParams.get('state')
        const error = url.searchParams.get('error')
        const handoffId = url.searchParams.get('handoff')
        // A second delivery of a spent state, bounced here from the
        // registered callback host (refuseOrReplayState below).
        const replayState = url.searchParams.get('replay')
        // Where the opener tab lives. The canonical app origin until the flow
        // row says otherwise; never derived from the request itself.
        let responseOrigin = new URL(appUrl).origin

        // Connector branch: a self-hosted instance started this SKV consent
        // through the /api/connect/skv broker, which registered OUR redirect
        // uri and a signed connector state. We never exchange the code here
        // (the instance does, through the broker's /oauth/token): just bounce
        // the browser back to the instance with the code + its original
        // state, so no per-instance redirect uri is registered at SKV.
        if (!handoffId && isConnectorState(state)) {
          const verified = verifyConnectorState(state as string)
          if (!verified.ok || verified.payload.svc !== 'skv') {
            return NextResponse.redirect(`${appUrl}/?connector_error=${encodeURIComponent(verified.ok ? 'wrong_service' : verified.reason)}`)
          }
          const ret = new URL(verified.payload.ret)
          if (error) ret.searchParams.set('error', error)
          const errorDescription = url.searchParams.get('error_description')
          if (errorDescription) ret.searchParams.set('error_description', errorDescription)
          if (code) ret.searchParams.set('code', code)
          if (verified.payload.st) ret.searchParams.set('state', verified.payload.st)
          ret.searchParams.set('connector_state', state as string)
          return NextResponse.redirect(ret.toString())
        }

        // responseOrigin is the opener origin of the pages below (jsLiteral,
        // responseHeaders): deployment configuration or the server-validated
        // origin written by /authorize, never callback input.

        // Build an HTML response that detects whether we're running inside an
        // OAuth popup. If `window.opener` exists, post a message back to the
        // parent and close the popup. Otherwise fall back to a plain redirect
        // (preserves the legacy non-popup connect flow). Both go to the
        // origin the flow started on. The fallback uses location.replace so
        // this callback URL (whose code and state are consumed) drops out of
        // history: navigating Back from the landing page must not re-run the
        // callback into a guaranteed state error.
        const respondWithSuccess = (fallbackPath: string) => {
          const nonce = requestCspNonce(request.headers)
          const html = renderPopupOutcomePage({
            title: 'Anslutningen lyckades',
            note: 'Du kan stänga det här fönstret.',
            cspNonce: nonce,
            script: `
            if (window.opener) {
              window.opener.postMessage({ type: 'skatteverket-oauth-success' }, ${jsLiteral(responseOrigin)});
              window.close();
            } else {
              window.location.replace(${jsLiteral(`${responseOrigin}${fallbackPath}`)});
            }
          `,
          })
          return new Response(html, {
            status: 200,
            headers: responseHeaders(nonce),
          })
        }

        // Once the flow row is known the message goes to the opener's own
        // origin and is guaranteed to arrive, so the tab stays open on error:
        // the reason stays on screen and cannot become an invisible "nothing
        // happens". Before the row is known (unknown, expired or replayed
        // state or handoff) the target is a guess, and a brand opener would
        // never hear it: then the tab closes so the panels' closed-tab
        // watcher resets them instead of leaving Connect disabled forever.
        const respondWithError = (
          reason: string,
          fallbackPath: string,
          options: { closeTab?: boolean } = {},
        ) => oauthErrorPage(request, reason, responseOrigin, `${responseOrigin}${fallbackPath}`, options)

        const defaultErrorPath = (msg: string) =>
          `/reports?tab=vat-declaration&skv_error=${encodeURIComponent(msg)}`
        const successPathFor = (returnTo: string | null) =>
          returnTo
            ? `${returnTo}${returnTo.includes('?') ? '&' : '?'}skv_connected=true`
            : `/reports?tab=vat-declaration&skv_connected=true`

        if (!handoffId && !replayState && ((!code && !error) || !state)) {
          return respondWithError('Saknar auktoriseringskod', defaultErrorPath('Saknar auktoriseringskod'), { closeTab: true })
        }

        const { createServiceClient } = await import('@/lib/supabase/server')
        const db = createServiceClient()

        // Resolve the flow. Hop 2 arrives with a handoff id; hop 1 (or the
        // only hop, when the callback host is the app host) with the
        // provider's state. Both consumes are atomic and single-use, and
        // every failure (unknown, forged, expired, replayed, wrong origin) is
        // the same answer: this route is unauthenticated and must not be an
        // oracle. The one exception is answerReplay below: a second delivery
        // of a spent state, for its own signed-in initiator whose connection
        // that flow stored. The handoff is claimed for the validated origin this
        // request arrived on: decided by host with the scheme from
        // configuration, so a proxy that drops x-forwarded-proto cannot make
        // hop 2 disagree with what /authorize recorded.
        //
        // On the hop that finishes the flow (it has the initiating origin's
        // cookies), the completing browser is bound to the initiator BEFORE
        // the one-shot row is spent: the row names who started the flow, and
        // the tokens below are stored for that user with the service client.
        // A session-less arrival goes to login and resumes into this very
        // URL; a different user is refused and the row stays claimable for
        // the initiator; only then is the row consumed. A victim lured into
        // approving a consent someone else started thus never has their
        // BankID-authorised access stored under that someone, and nobody
        // can burn a live flow by merely reaching its URL signed out.
        //
        // Membership is checked here as well, before the consume: the
        // service-role token write below has no RLS backstop, membership
        // can be revoked between /authorize and this callback (#1091), and
        // a revoked initiator must not burn the one-shot provider code on
        // the way to being refused.
        const isCompanyMember = async (companyId: string, userId: string) => {
          const { data: membership, error: membershipError } = await db
            .from('company_members')
            .select('user_id')
            .eq('company_id', companyId)
            .eq('user_id', userId)
            .maybeSingle()
          // An unread membership refuses, before the one-shot row is spent, so
          // the initiator can try again; logged so it is not read as a revoked member.
          if (membershipError) {
            log.warn('company membership unreadable in the skatteverket callback', { message: membershipError.message, code: membershipError.code })
            return false
          }
          return Boolean(membership)
        }
        const bindInitiator = async (identity: { userId: string; companyId: string; origin: string }) => {
          responseOrigin = identity.origin
          const initiator = await requireFlowInitiator(request, identity.userId, {
            flow: 'skatteverket.callback',
            returnOrigin: identity.origin,
          })
          if (!initiator.ok) {
            if (initiator.reason === 'no_session') return { userId: null, response: initiator.response }
            return {
              userId: null,
              response: respondWithError(
                FLOW_INITIATOR_MISMATCH_MESSAGE,
                defaultErrorPath(FLOW_INITIATOR_MISMATCH_MESSAGE),
              ),
            }
          }
          if (!(await isCompanyMember(identity.companyId, initiator.userId))) {
            return {
              userId: null,
              response: respondWithError(
                'Behörighet saknas för företaget',
                defaultErrorPath('Behörighet saknas för företaget'),
              ),
            }
          }
          return { userId: initiator.userId, response: null }
        }

        // Every refused state or handoff: the same page whatever the check
        // (no oracle), and one log line naming the check. Never the state
        // or handoff value, never whose flow it was.
        const refuseFlow = (check: string, detail: Record<string, string> = {}) => {
          log.warn('skatteverket callback refused the flow', { check, ...detail })
          return respondWithError(SKV_STATE_REJECTED_MESSAGE, defaultErrorPath(SKV_STATE_REJECTED_MESSAGE), { closeTab: true })
        }

        // The connection a spent flow stored: tokens for its user and
        // company stored after it started. A first delivery still
        // exchanging is waited for, up to SKV_REPLAY_WAIT_AFTER_USE_MS
        // after it consumed the state. An unreadable token is no connection.
        const connectionStoredBy = async (spent: UsedOAuthFlow): Promise<boolean> => {
          const waitUntil = spent.usedAt + SKV_REPLAY_WAIT_AFTER_USE_MS
          for (;;) {
            let storedAt: number | null
            try {
              storedAt = (await getTokens(db, spent.userId, spent.companyId))?.stored_at ?? null
            } catch (err) {
              log.warn('stored connection unreadable for a second callback delivery', {
                error: (err as Error).message,
              })
              return false
            }
            if (storedAt !== null && storedAt >= spent.startedAt) return true
            if (Date.now() + SKV_REPLAY_POLL_MS > waitUntil) return false
            await new Promise((resolve) => setTimeout(resolve, SKV_REPLAY_POLL_MS))
          }
        }

        // A second delivery of a provider redirect whose state is already
        // spent: a phone that opens Skatteverket's redirect in a second tab
        // sends the same URL twice, one tab connects and the other used to
        // show the refusal. It never consumes, exchanges or stores anything.
        // It lands where the first delivery landed only for the signed-in
        // initiator, still a member, once the connection that flow stored
        // exists. A signed-out arrival is not sent to login: it is refused.
        const answerReplay = async (spent: UsedOAuthFlow): Promise<Response> => {
          const initiator = await requireFlowInitiator(request, spent.userId, {
            flow: 'skatteverket.callback.replay',
            returnOrigin: spent.origin,
          })
          if (!initiator.ok) {
            return refuseFlow('used', { replay: initiator.reason === 'no_session' ? 'signed_out' : 'other_user' })
          }
          if (!(await isCompanyMember(spent.companyId, initiator.userId))) {
            return refuseFlow('used', { replay: 'not_member' })
          }
          if (!(await connectionStoredBy(spent))) return refuseFlow('used', { replay: 'not_connected' })
          responseOrigin = spent.origin
          log.info('skatteverket callback answered a second delivery of a connected flow', {
            companyId: spent.companyId,
          })
          return respondWithSuccess(successPathFor(spent.returnTo))
        }

        // A state the peek or the consume refused: name the check, and
        // recognise a second delivery of a spent flow. On the origin the
        // flow started on the session is here, so it is answered here. On
        // the registered callback host no session can be: the browser goes
        // to that origin with the spent state (never the provider code),
        // where the branch below answers it.
        const refuseOrReplayState = async (): Promise<Response> => {
          const inspected = await inspectOAuthFlowState(db, state as string, 'skatteverket')
          if (inspected.status !== 'used') {
            return refuseFlow(inspected.status === 'live' ? 'lookup_failed' : inspected.status)
          }
          if (requestMatchesOrigin(request, inspected.flow.origin)) return answerReplay(inspected.flow)
          const target = new URL('/api/extensions/ext/skatteverket/callback', inspected.flow.origin)
          target.searchParams.set('replay', inspected.flow.id)
          return new Response(null, {
            status: 302,
            headers: {
              Location: target.toString(),
              'Cache-Control': 'no-store',
              'Referrer-Policy': 'no-referrer',
            },
          })
        }

        if (replayState) {
          const inspected = await inspectOAuthFlowState(db, replayState, 'skatteverket')
          if (inspected.status !== 'used') return refuseFlow(inspected.status, { replay: 'bounced' })
          if (inspected.flow.origin !== (await resolveOAuthOrigin(request))) {
            return refuseFlow('used', { replay: 'wrong_origin' })
          }
          return answerReplay(inspected.flow)
        }

        let flow: OAuthFlow
        let providerError: string | null = null
        let boundUserId: string | null = null
        if (handoffId) {
          const arrivedOn = await resolveOAuthOrigin(request)
          const identity = await peekOAuthFlowHandoff(db, handoffId, arrivedOn, 'skatteverket')
          if (!identity) {
            return refuseFlow(await inspectOAuthFlowHandoff(db, handoffId, arrivedOn, 'skatteverket'))
          }
          const bound = await bindInitiator(identity)
          if (bound.response) return bound.response
          boundUserId = bound.userId
          const handoff = await consumeOAuthFlowHandoff(db, handoffId, arrivedOn, 'skatteverket')
          if (!handoff) {
            return refuseFlow(await inspectOAuthFlowHandoff(db, handoffId, arrivedOn, 'skatteverket'))
          }
          flow = handoff
          code = handoff.providerCode
          providerError = handoff.providerError
        } else {
          const identity = await peekOAuthFlowState(db, state as string, 'skatteverket')
          if (!identity) return refuseOrReplayState()
          // Single hop (the callback host is the initiating host): bind here.
          // Hop 1 on the registered host has no session to bind; hop 2 does.
          if (requestMatchesOrigin(request, identity.origin)) {
            const bound = await bindInitiator(identity)
            if (bound.response) return bound.response
            boundUserId = bound.userId
          }
          const consumed = await consumeOAuthFlowState(db, state as string, 'skatteverket')
          // Lost to a concurrent delivery of the same redirect, or expired
          // since the peek.
          if (!consumed) return refuseOrReplayState()
          flow = consumed
          if (error) {
            // Skatteverket's code and description are for the log. What is
            // carried on (to the page, or through the handoff) is our own
            // sentence for the code.
            log.warn('skatteverket login returned an error', {
              companyId: consumed.companyId,
              error: error.slice(0, 100),
              errorDescription: url.searchParams.get('error_description')?.slice(0, 500) ?? null,
            })
            providerError = skvConsentErrorMessage(error)
          }
        }
        responseOrigin = flow.origin

        const successPath = successPathFor(flow.returnTo)
        const errorPath = (msg: string) =>
          flow.returnTo
            ? `${flow.returnTo}${flow.returnTo.includes('?') ? '&' : '?'}skv_error=${encodeURIComponent(msg)}`
            : defaultErrorPath(msg)

        // Hop 1 on the registered callback host: no session for the
        // initiating origin can exist here. Stash the provider's result on
        // the row (encrypted, under a separate handoff id) and send the
        // browser to the origin the flow started on. Provider credentials
        // never enter this URL. Compared by host only: see requestHost.
        if (!handoffId && !requestMatchesOrigin(request, flow.origin)) {
          let nextHandoff: string
          try {
            nextHandoff = await mintOAuthFlowHandoff(
              db,
              flow,
              providerError !== null ? { providerError } : { providerCode: code as string },
            )
          } catch (err) {
            // The state is spent; the user restarts. The response must still
            // be the callback page, so the opener hears it and resets.
            log.error('oauth handoff mint failed', err as Error, { companyId: flow.companyId })
            return respondWithError(
              'Ett tekniskt fel uppstod. Försök igen.',
              errorPath('Ett tekniskt fel uppstod'),
            )
          }
          const target = new URL('/api/extensions/ext/skatteverket/callback', flow.origin)
          target.searchParams.set('handoff', nextHandoff)
          return new Response(null, {
            status: 302,
            headers: {
              Location: target.toString(),
              'Cache-Control': 'no-store',
              'Referrer-Policy': 'no-referrer',
            },
          })
        }

        // Bound above, before the consume. Re-checked here only because the
        // row was read twice: the session that passed the identity check is
        // the one that must own the tokens.
        if (!boundUserId || boundUserId !== flow.userId) {
          log.error('oauth callback bound user diverged from the consumed flow', {
            companyId: flow.companyId,
          })
          return respondWithError(SKV_SESSION_MISSING_MESSAGE, errorPath(SKV_SESSION_MISSING_MESSAGE))
        }
        const userId = boundUserId
        const companyId = flow.companyId

        if (providerError !== null) {
          // A handoff holds what hop 1 stored. Only the callback's own
          // sentences are printed, whatever the row carried.
          const reason = SKV_CONSENT_MESSAGES.has(providerError) ? providerError : SKV_CONSENT_FAILED_MESSAGE
          return respondWithError(reason, errorPath(reason))
        }
        if (!code) {
          return respondWithError(SKV_STATE_REJECTED_MESSAGE, errorPath(SKV_STATE_REJECTED_MESSAGE))
        }

        try {
          // The exchange must repeat the redirect_uri SKV saw and the PKCE
          // verifier /authorize generated; both come from the row.
          const tokens = await exchangeCodeForTokens(
            code,
            flow.redirectUri,
            flow.codeVerifier ?? undefined,
            flow.connectorState ?? undefined,
          )
          await storeTokens(db, userId, tokens, companyId)

          // Refresh Skatteverket-derived data AFTER the response is sent.
          // Right-after-consent is still the one reliable window for a
          // personal-token fetch (SKV per-flow tokens live ~65 minutes), but
          // the sync (skattekonto fetch + AGI auto-settle + kvittens
          // re-checks) can take tens of seconds. This handler previously
          // awaited it, which held the redirect open while the popup kept
          // displaying SKV's already-consumed consent page; users read that
          // as "I approved and nothing happened". The eager promise +
          // after() pattern (mirrors the enable-banking finalize page) sends
          // the success page immediately and keeps the serverless function
          // alive until the refresh settles; the connect panels do a delayed
          // status refetch to pick up the synced data. Best-effort: a
          // refresh failure must never fail the connect that just succeeded.
          const refreshPromise = runPostConnectRefresh(db, userId, companyId)
            .then(() => undefined)
            .catch((refreshErr) => {
              log.error('post-connect refresh failed', refreshErr, { companyId, userId })
            })
          try {
            after(() => refreshPromise)
          } catch {
            // Outside a request scope (unit tests, plain node server): the
            // eager promise still drives the refresh to completion.
          }

          return respondWithSuccess(successPath)
        } catch (err) {
          log.error('token exchange failed', err, { companyId, userId })
          // BankID auth codes expire after 5 minutes. Surface timeouts distinctly
          // so the user retries quickly instead of exhausting the code window.
          // Every other failure gets one fixed sentence, unless the thrown
          // text was itself written in Swedish for the person (the
          // connector's "starta om anslutningen"). The thrown text of a
          // failed token store is an upstream's: it stays in the log line
          // above (crm#1944).
          const message = err instanceof TimeoutError
            ? 'Tidsgränsen mot Skatteverket överskreds: försök igen med BankID'
            : userFacingFailure(err, SKV_CONNECT_FAILED_MESSAGE)
          return respondWithError(message, errorPath(message))
        }
      },
    },

    // ── Connection status ───────────────────────────────────────────
    {
      method: 'GET',
      path: '/status',
      handler: async (_request: Request, ctx: ExtensionContext) => {
        const tokens = await getTokens(ctx.supabase, ctx.userId, ctx.companyId)
        const environment = getSkatteverketEnvironment()
        const disabled = (process.env.SKATTEVERKET_DISABLED ?? '').toLowerCase() === 'true'
        // Reads run on Accounted's ombud grant: the personal session below
        // only matters for signing, so the reconnect prompts stand down
        // (skvStatusNeedsReconnect). `connected` keeps meaning "this user
        // has a BankID connection", which the submit panels still need.
        const ombud = await hasOmbudReadAccess(ctx.companyId).catch(() => false) // unknown shows the BankID prompts, as before ombud existed

        if (!tokens) {
          return NextResponse.json({ connected: false, ombud, environment, disabled })
        }

        const expired = tokens.expires_at < Date.now()
        // Honest refreshability: SKV's per-flow refresh token dies 65 minutes
        // after issue, five minutes past access-token expiry. A stored
        // refresh token past that window is not "can refresh"; reporting it
        // as such kept the reconnect banner silent for days.
        const canRefresh = isSkvSessionRefreshable({
          expiresAt: tokens.expires_at,
          hasRefreshToken: tokens.refresh_token !== null,
          refreshCount: tokens.refresh_count,
        })

        // Persisted health, written by the crons when they hit a terminal
        // auth state. Lets the settings panel prompt for re-consent
        // proactively instead of only after a live failure.
        const health = await getTokenHealth(ctx.supabase, ctx.userId, ctx.companyId)

        // Skatteverket's last answer when it would not hand the skattekonto
        // over (no account yet, person not authorized): the panel says so
        // instead of the sync failing silently every hour (B07).
        const unavailable = await ctx.settings
          .get<SkattekontoUnavailableState>(SKATTEKONTO_UNAVAILABLE_KEY)
          .catch((err) => {
            log.warn('skattekonto unavailable state unreadable', err)
            return null
          })

        return NextResponse.json({
          connected: true,
          ombud,
          expired,
          canRefresh,
          needsReconsent: health?.status === 'needs_reconsent',
          lastErrorCode: health?.last_error_code ?? null,
          skattekontoUnavailable: unavailable?.reason
            ? { reason: unavailable.reason, since: unavailable.since, checkedAt: unavailable.checkedAt }
            : null,
          scope: tokens.scope,
          expiresAt: new Date(tokens.expires_at).toISOString(),
          environment,
          disabled,
        })
      },
    },

    // ── Disconnect ──────────────────────────────────────────────────
    {
      method: 'POST',
      path: '/disconnect',
      // Deletes only the caller's own token: anyone may always take their own
      // access away, a viewer included.
      viewerMay: true,
      handler: async (_request: Request, ctx: ExtensionContext) => {
        await deleteTokens(ctx.supabase, ctx.userId, ctx.companyId)
        return NextResponse.json({ success: true })
      },
    },

    // ══════════════════════════════════════════════════════════════
    // System connection (ombud + organization certificate)
    //
    // The hybrid auth model's per-company side: the user grants Accounted's
    // org number a behorighet at Skatteverket's Ombud och behorigheter
    // e-service (one-time BankID signature), we verify it with a probe on
    // SYSTEM credentials, and background reads stop depending on the
    // 65-minute personal token. All of it is inert until
    // SKATTEVERKET_SYSTEM_AUTH_MODE is switched on.
    // ══════════════════════════════════════════════════════════════

    // ── System connection: status + instructions ────────────────────
    {
      method: 'GET',
      path: '/system-connection',
      handler: async (_request: Request, ctx: ExtensionContext) => {
        // An availability read: a company without the Skatteverket feature
        // hears "not available", the answer it gets with system auth off, not
        // a refusal.
        const entitled = (await requireSkvCapability(ctx)) === null
        const mode = getSystemAuthMode()
        const available = entitled && mode !== 'off' && isSystemAuthConfigured()
        if (!available) {
          // A row the company opted into while it had the feature (a lapsed
          // trial) still counts as live for the migration reset: its status
          // comes along, so the card can offer Koppla från and nothing else.
          const leftover = await getConnection(ctx.companyId, currentSkvEnvironment())
          return NextResponse.json(
            leftover && leftover.status !== 'revoked'
              ? { available: false, mode, connection: { status: leftover.status } }
              : { available: false, mode }
          )
        }

        const connection = await getConnection(ctx.companyId, currentSkvEnvironment())
        return NextResponse.json({
          available: true,
          mode,
          environment: currentSkvEnvironment(),
          // What the user grants the behorigheter to, plus where.
          ombud_org_number: getOmbudOrgNumber(),
          grant_url: OMBUD_COMPANY_GUIDE_URL,
          behorigheter: [
            { key: 'lasombud', label: 'Skattekonto, bara läsbehörighet' },
            { key: 'moms_ombud', label: 'Momsdeklaration, ombud' },
          ],
          cert: getSystemCertInfo(),
          connection,
          // What the settings card shows: not appointed, waiting on
          // Skatteverket, appointed or withdrawn, per behörighet.
          appointment: ombudAppointment(connection),
        })
      },
    },

    // ── System connection: verify (probe the grants) ────────────────
    {
      method: 'POST',
      path: '/system-connection/verify',
      handler: async (_request: Request, ctx: ExtensionContext) => {
        const blocked = await requireSkvCapability(ctx)
        if (blocked) return blocked
        const roleBlocked = await requireSkvWriteRole(ctx)
        if (roleBlocked) return roleBlocked

        if (getSystemAuthMode() === 'off' || !isSystemAuthConfigured()) {
          return NextResponse.json(
            { error: 'Systemanslutningen är inte aktiverad i den här installationen.' },
            { status: 503 }
          )
        }

        // Manual probes are rate limited: one per minute per company, timed
        // on the last real probe (lasombud_checked_at). A deep link minted
        // since then lifts it (verifyRateLimited): the appoint button's own
        // register check runs just before the link it hands out.
        const existing = await getConnection(ctx.companyId, currentSkvEnvironment())
        if (verifyRateLimited(existing)) {
          // The wait is named (body and Retry-After), so the page can check
          // again by itself when the minute is up instead of leaving the
          // person to come back and click (for #206).
          const retryAfterSeconds = ombudVerifyRetryAfterSeconds(
            existing?.lasombud_checked_at ?? null,
            Date.now(),
            MANUAL_PROBE_INTERVAL_MS,
          )
          return NextResponse.json(
            { error: 'Vänta en minut mellan verifieringar.', connection: existing, retry_after_seconds: retryAfterSeconds },
            { status: 429, headers: { 'Retry-After': String(retryAfterSeconds) } }
          )
        }

        const { data: settings, error: settingsError } = await ctx.supabase
          .from('company_settings')
          .select('org_number, entity_type')
          .eq('company_id', ctx.companyId)
          .maybeSingle()
        // An unread row is not a missing number.
        if (settingsError) return handleSkvError(dbError(settingsError, 'company_settings read failed'))
        // No number: the refusal every Skatteverket door gives for it, with
        // where it is filled in (SKV_ORG_NUMBER_MISSING).
        if (!settings?.org_number) return handleSkvError(orgNumberMissingRefusal())
        try {
          const orgNumber = formatRedovisare(
            settings.org_number as string,
            parseEntityType(settings.entity_type)
          )

          const refusedForVerify = await ombudClaimRefusal(ctx.companyId, orgNumber)
          if (refusedForVerify) return refusedForVerify

          // Each probe call is audited by the transport.
          const result = await probeCompanyGrants(ctx.companyId, orgNumber, ctx.userId)
          return NextResponse.json({
            data: {
              connection: result.connection,
              // Spelled-out per-behorighet outcome so the UI can say
              // "läsombud OK, momsbehörighet saknas fortfarande".
              lasombud: result.lasombud,
              moms_ombud: result.momsOmbud,
            },
          })
        } catch (err) {
          return handleSkvError(err)
        }
      },
    },

    // ── System connection: deep link to appoint Accounted as ombud ──
    // Ombudshantering v2 mints a link into Skatteverket's e-service with
    // Accounted pre-filled as ombud and both roles pre-selected; the company
    // only signs with BankID there. Runs on the system identity (the link's
    // ombud is whoever holds the token), so it needs the same configuration
    // as verify. It asks the register first: a company that already
    // appointed the app with both roles gets `already_appointed` and no link.
    {
      method: 'POST',
      path: '/system-connection/deeplink',
      handler: async (_request: Request, ctx: ExtensionContext) => {
        const company = await ombudLinkCompany(ctx)
        if ('answer' in company) return company.answer
        const minted = await newOmbudLink(ctx, company.orgNumber)
        if ('answer' in minted) return minted.answer
        return NextResponse.json({ data: ombudLinkFields(minted.link) })
      },
    },

    // ── System connection: the same link, mailed to the signatory ───
    // The caller names an address and nothing else: the link is made here,
    // the words are the template's, and one press is one mail
    // (lib/email/send-ombud-link.ts says what holds the rest back). The
    // answer carries the link whatever came of the mail, to copy.
    {
      method: 'POST',
      path: '/system-connection/deeplink/mail',
      handler: async (request: Request, ctx: ExtensionContext) => {
        const asked = await readOmbudLinkMail(request, ctx)
        if ('answer' in asked) return asked.answer
        const { service, mail, draft, orgNumber } = asked

        const claim = await claimOmbudLinkMail(service, mail).catch((err: unknown) => notMailed(err, ctx))
        if (!claim) return errorResponseFromCode('OMBUD_LINK_ALREADY_MAILED', log)
        if ('answer' in claim) return claim.answer
        const minted = await newOmbudLink(ctx, orgNumber)
        if ('answer' in minted) {
          await claim.release()
          return minted.answer
        }
        const { link } = minted
        const outcome = await sendOmbudLinkMail(service, {
          ...mail,
          claim,
          draft,
          link: { url: link.djuplank, lastDay: link.expiresOn },
          log,
        })
        return NextResponse.json({ data: { ...ombudLinkFields(link), mail: outcome } })
      },
    },

    // The mail as it will be sent, before its link is made: makes, keeps and
    // sends nothing. A POST so that the address stays out of URLs and logs.
    {
      method: 'POST',
      path: '/system-connection/deeplink/mail/preview',
      handler: async (request: Request, ctx: ExtensionContext) => {
        const asked = await readOmbudLinkMail(request, ctx)
        if ('answer' in asked) return asked.answer
        const { data } = asked.draft
        const { subject, html } = ombudLinkEmail({ ...data, url: null, lastDay: ombudDeepLinkLastDay() })
        return NextResponse.json({ data: { subject, html, reply_to: data.requesterEmail } })
      },
    },

    // ── System connection: revoke locally ───────────────────────────
    {
      method: 'DELETE',
      path: '/system-connection',
      handler: async (_request: Request, ctx: ExtensionContext) => {
        const roleBlocked = await requireSkvWriteRole(ctx)
        if (roleBlocked) return roleBlocked

        // Marks the local row revoked (kept for history). Withdrawing the
        // actual behorighet happens at skatteverket.se; this only stops us
        // from using system credentials for the company. It is also what
        // clears the migration reset's integrations blocker, so a failed
        // write is never reported as done.
        const revoked = await markConnectionRevoked(ctx.companyId, currentSkvEnvironment())
        if (!revoked) {
          return NextResponse.json(
            { error: 'Ombudet kunde inte kopplas från. Försök igen.' },
            { status: 500 }
          )
        }
        return NextResponse.json({ success: true })
      },
    },

    // ── Validate declaration (dry run) ──────────────────────────────
    // Sends momsuppgift to Skatteverket's /kontrollera endpoint.
    // Returns ERROR/WARNING/OK without saving anything.
    {
      method: 'POST',
      path: '/declaration/validate',
      // A dry run at Skatteverket's /kontrollera: files and saves nothing.
      viewerMay: true,
      handler: async (request: Request, ctx: ExtensionContext) => {
        const blocked = await requireSkvCapability(ctx)
        if (blocked) return blocked

        try {
          const { redovisare, redovisningsperiod, momsuppgift } =
            await parseDeclarationRequest(request, ctx)

          const response = await skvRequest(
            ctx.supabase,
            ctx.userId,
            ctx.companyId,
            'POST',
            `/kontrollera/${redovisare}/${redovisningsperiod}`,
            { endpoint: 'declaration/validate', agRegistreradId: redovisare, redovisningsperiod },
            momsuppgift
          )

          if (!response.ok) {
            ctx.log.error('VAT validate refused', { redovisningsperiod, status: response.status })
            return vatRefusalResponse(response, 'validate')
          }

          // Kontrollera answers the kontrollresultat itself (status and
          // resultat at the top level, RAML 200_kontrollresultat.raml). The
          // panel reads { kontrollResultat }, as from the utkast answer.
          const kontrollResultat = readKontrollResultat(await response.json().catch(() => null))
          if (!kontrollResultat) {
            // Read as no findings, an answer we cannot read would tell the
            // person Skatteverket had no objections.
            ctx.log.error('VAT validate answer unreadable', { redovisningsperiod })
            return NextResponse.json(
              { error: 'Skatteverkets svar på kontrollen gick inte att läsa. Försök igen om en stund.' },
              { status: 502 }
            )
          }
          return NextResponse.json({ data: { kontrollResultat } })
        } catch (err) {
          return handleSkvError(err)
        }
      },
    },

    // ── Save draft ──────────────────────────────────────────────────
    // Saves momsuppgift to Skatteverket's "Eget utrymme".
    // Returns validation results. Optionally lock for signing.
    {
      method: 'POST',
      path: '/declaration/draft',
      handler: async (request: Request, ctx: ExtensionContext) => {
        const blocked = await requireSkvCapability(ctx)
        if (blocked) return blocked
        const roleBlocked = await requireSkvWriteRole(ctx)
        if (roleBlocked) return roleBlocked

        try {
          // Read as the submit chain reads it, inside the SIE import's read
          // lease: no draft is saved from books an unfinished import holds
          // (SIE_IMPORT_UNFINISHED, answered by handleSkvError). PUT
          // /declaration/lock locks the saved draft for signing without
          // reading the books again.
          const input = await parseDeclarationInput(request)
          const { redovisare, redovisningsperiod, momsuppgift, verdict } =
            await readVatDeclarationForFiling(ctx.supabase, ctx.companyId, input)

          // The "Kontroll av underlaget" gate on the server, before anything
          // reaches Eget utrymme: the panel's own check is no gate for a
          // caller that posts here directly.
          if (verdict.blocked) {
            const refused = vatDeclarationIncompleteFailure(verdict.checks)
            return NextResponse.json(
              {
                error: refused.error,
                code: 'VAT_DECLARATION_INCOMPLETE',
                stage: refused.stage,
                completeness_checks: refused.completenessChecks,
              },
              { status: refused.httpStatus }
            )
          }

          const response = await skvRequest(
            ctx.supabase,
            ctx.userId,
            ctx.companyId,
            'POST',
            `/utkast/${redovisare}/${redovisningsperiod}`,
            { endpoint: 'declaration/draft', agRegistreradId: redovisare, redovisningsperiod },
            momsuppgift
          )

          if (!response.ok) {
            ctx.log.error('VAT draft refused', { redovisningsperiod, status: response.status })
            return vatRefusalResponse(response, 'draft')
          }

          const data = await response.json()

          // Track submission status
          await ctx.settings.set(
            `submission_${redovisningsperiod}`,
            JSON.stringify({
              status: 'draft_saved',
              redovisare,
              redovisningsperiod,
              kontrollresultat: readKontrollResultat(data),
              updatedAt: new Date().toISOString(),
            })
          )

          return NextResponse.json({ data })
        } catch (err) {
          return handleSkvError(err)
        }
      },
    },

    // ── Fetch draft ─────────────────────────────────────────────────
    {
      method: 'GET',
      path: '/declaration/draft',
      handler: async (request: Request, ctx: ExtensionContext) => {
        try {
          const { redovisare, redovisningsperiod } = await parseQueryParams(request, ctx)

          const response = await skvRequest(
            ctx.supabase,
            ctx.userId,
            ctx.companyId,
            'GET',
            `/utkast/${redovisare}/${redovisningsperiod}`,
            {
              endpoint: 'declaration/draft/read',
              agRegistreradId: redovisare,
              redovisningsperiod,
              okStatuses: [404],
            }
          )

          if (response.status === 404) {
            return NextResponse.json({ data: null })
          }

          if (!response.ok) return vatRefusalResponse(response, 'draft_read')

          const data = await response.json()
          return NextResponse.json({ data })
        } catch (err) {
          return handleSkvError(err)
        }
      },
    },

    // ── Delete draft ────────────────────────────────────────────────
    {
      method: 'DELETE',
      path: '/declaration/draft',
      handler: async (request: Request, ctx: ExtensionContext) => {
        const roleBlocked = await requireSkvWriteRole(ctx)
        if (roleBlocked) return roleBlocked

        try {
          const { redovisare, redovisningsperiod } = await parseQueryParams(request, ctx)

          const response = await skvRequest(
            ctx.supabase,
            ctx.userId,
            ctx.companyId,
            'DELETE',
            `/utkast/${redovisare}/${redovisningsperiod}`,
            { endpoint: 'declaration/draft/delete', agRegistreradId: redovisare, redovisningsperiod }
          )

          if (response.status !== 204 && !response.ok) return vatRefusalResponse(response, 'draft_delete')

          await ctx.settings.clear(`submission_${redovisningsperiod}`)
          return NextResponse.json({ success: true })
        } catch (err) {
          return handleSkvError(err)
        }
      },
    },

    // ── Lock draft for signing ──────────────────────────────────────
    // Returns a signeringslänk (deep link) that the user opens
    // in a new tab to sign with BankID on Skatteverket's site.
    {
      method: 'PUT',
      path: '/declaration/lock',
      handler: async (request: Request, ctx: ExtensionContext) => {
        const blocked = await requireSkvCapability(ctx)
        if (blocked) return blocked
        const roleBlocked = await requireSkvWriteRole(ctx)
        if (roleBlocked) return roleBlocked

        try {
          const { redovisare, redovisningsperiod } = await parseQueryParams(request, ctx)

          // The chain's lock step (lib/vat-submit.ts): a lock that got no
          // answer in time, but was made, has no signing link to hand over.
          const lock = await lockVatDraft(ctx, redovisare, redovisningsperiod)
          if (lock.kind === 'locked_unanswered') {
            return NextResponse.json({ error: VAT_LOCKED_UNANSWERED_SV, locked_without_link: true }, { status: 504 })
          }
          const response = lock.response

          if (!response.ok) return vatRefusalResponse(response, 'lock')

          const lockedAt = new Date()
          const data = await response.json()

          // The one-click chain's writer: the lock's time and the filings
          // already on file ride along (lib/vat-lock-state.ts).
          await ctx.settings.set(
            `submission_${redovisningsperiod}`,
            await lockedSubmissionState(
              ctx,
              { redovisare, redovisningsperiod, ...vatPeriodFromRequest(request), signeringsLank: data.signeringsLank },
              lockedAt,
            )
          )

          return NextResponse.json({ data })
        } catch (err) {
          return handleSkvError(err)
        }
      },
    },

    // ── Unlock draft ────────────────────────────────────────────────
    {
      method: 'DELETE',
      path: '/declaration/lock',
      handler: async (request: Request, ctx: ExtensionContext) => {
        const roleBlocked = await requireSkvWriteRole(ctx)
        if (roleBlocked) return roleBlocked

        try {
          const { redovisare, redovisningsperiod } = await parseQueryParams(request, ctx)

          const response = await skvRequest(
            ctx.supabase,
            ctx.userId,
            ctx.companyId,
            'DELETE',
            `/las/${redovisare}/${redovisningsperiod}`,
            { endpoint: 'declaration/unlock', agRegistreradId: redovisare, redovisningsperiod }
          )

          if (response.status !== 204 && !response.ok) return vatRefusalResponse(response, 'unlock')

          await ctx.settings.set(
            `submission_${redovisningsperiod}`,
            JSON.stringify({
              status: 'draft_saved',
              redovisare,
              redovisningsperiod,
              updatedAt: new Date().toISOString(),
            })
          )

          return NextResponse.json({ success: true })
        } catch (err) {
          return handleSkvError(err)
        }
      },
    },

    // ── Awaiting signature ──────────────────────────────────────────
    // The period's locked declaration and its BankID link, from the state
    // the lock step stored: read-only and local, no call to Skatteverket.
    // The Moms page shows "Väntar på signering" from it when the lock
    // happened elsewhere, e.g. an approved submit_vat_declaration in
    // /pending, or before a reload (crm#1478). A lock Skatteverket deleted
    // unsigned after 30 days (seen by the kvittens cron) comes back as
    // `expired`, with no link: the page says to send the declaration again.
    {
      method: 'GET',
      path: '/declaration/signing',
      handler: async (request: Request, ctx: ExtensionContext) => {
        const redovisningsperiod = new URL(request.url).searchParams.get('redovisningsperiod') ?? ''
        if (!/^\d{6}$/.test(redovisningsperiod)) {
          return NextResponse.json({ error: 'Ogiltig redovisningsperiod' }, { status: 400 })
        }
        const stored = await ctx.settings.get<unknown>(`submission_${redovisningsperiod}`)
        const expired = expiredLockOf(stored)
        return NextResponse.json({ data: awaitingSignatureOf(stored), ...(expired ? { expired } : {}) })
      },
    },

    // ── One-click submit (kontrollera -> utkast -> lås) ─────────────
    // The whole "skicka för signering" chain behind one button. Validation
    // errors abort before anything is written to Eget utrymme; a lock
    // failure leaves the saved draft in place and says so (draft_saved),
    // so the UI can offer a lock-only retry instead of a full re-submit.
    {
      method: 'POST',
      path: '/declaration/submit',
      handler: async (request: Request, ctx: ExtensionContext) => {
        const blocked = await requireSkvCapability(ctx)
        if (blocked) return blocked
        const roleBlocked = await requireSkvWriteRole(ctx)
        if (roleBlocked) return roleBlocked

        try {
          const body = (await request.json()) as {
            periodType?: VatPeriodType
            year?: number
            period?: number
            fiscalPeriodId?: string
          }
          const { periodType, year, period, fiscalPeriodId } = body
          if (!periodType || !year || !period) {
            return NextResponse.json(
              { error: 'Saknar obligatoriska fält: periodType, year, period' },
              { status: 400 }
            )
          }

          const result = await submitVatDeclarationChain(
            ctx,
            { periodType, year, period, fiscalPeriodId },
            { validate: true }
          )

          if (!result.ok) {
            return NextResponse.json(
              {
                error: result.error,
                stage: result.stage,
                draft_saved: result.draftSaved,
                ...(result.lockedWithoutLink ? { locked_without_link: true } : {}),
                kontrollResultat: result.kontrollresultat,
                ...(result.completenessChecks
                  ? { code: 'VAT_DECLARATION_INCOMPLETE', completeness_checks: result.completenessChecks }
                  : {}),
                ...(result.skv ? { skv: result.skv } : {}),
              },
              { status: result.httpStatus }
            )
          }

          return NextResponse.json({
            data: {
              signeringsLank: result.signingUrl,
              redovisare: result.redovisare,
              redovisningsperiod: result.redovisningsperiod,
              kontrollResultat: result.kontrollresultat,
            },
          })
        } catch (err) {
          return handleSkvError(err)
        }
      },
    },

    // ── Fetch submitted declaration ─────────────────────────────────
    {
      method: 'GET',
      path: '/declaration/submitted',
      handler: async (request: Request, ctx: ExtensionContext) => {
        try {
          const { redovisare, redovisningsperiod } = await parseQueryParams(request, ctx)

          // resolveReadAuth: post-signing checks should outlive the user's
          // 65-minute session when the company has a moms_ombud grant, and
          // any member may read what another member's token fetches (#1673).
          const resolved = await resolveReadAuth(ctx.supabase, ctx.companyId, {
            requires: 'moms_ombud',
            userId: ctx.userId,
          })
          if (!resolved.ok) return readAuthFailureResponse(resolved.reason)
          // The same fetch as the v1 read service (lib/declaration-status.ts).
          const fetched = await fetchDeclarationView(
            resolved.auth,
            { view: 'inlamnat', companyId: ctx.companyId, userId: ctx.userId, redovisare, redovisningsperiod },
            ctx.log,
          )
          if (!fetched.ok) {
            return NextResponse.json(
              { error: fetched.failure.error, code: fetched.failure.code },
              { status: fetched.failure.http_status },
            )
          }

          // A non-null inlamnat means the period is filed: complete the
          // period's moms deadline. Best-effort, gated on the caller passing
          // the picker params (older clients omit them).
          if (fetched.body) {
            await completeVatDeadlineFromRequest(request, ctx, 'submitted')
          }

          // A declaration locked for signing rides along with its lock: the
          // answer lists every filing of the period, earlier ones included,
          // and only the lock tells the panel whether the locked declaration
          // is among them (vatFilingAfterLock, lib/skatteverket/inlamnat.ts).
          const lock = vatLockOf(await ctx.settings.get<unknown>(`submission_${redovisningsperiod}`))

          return NextResponse.json({ data: fetched.body, ...(lock ? { lock } : {}) })
        } catch (err) {
          return handleSkvError(err)
        }
      },
    },

    // ── Fetch decided declaration ───────────────────────────────────
    {
      method: 'GET',
      path: '/declaration/decided',
      handler: async (request: Request, ctx: ExtensionContext) => {
        try {
          const { redovisare, redovisningsperiod } = await parseQueryParams(request, ctx)

          // resolveReadAuth: post-signing checks should outlive the user's
          // 65-minute session when the company has a moms_ombud grant, and
          // any member may read what another member's token fetches (#1673).
          const resolved = await resolveReadAuth(ctx.supabase, ctx.companyId, {
            requires: 'moms_ombud',
            userId: ctx.userId,
          })
          if (!resolved.ok) return readAuthFailureResponse(resolved.reason)
          // The same fetch as the v1 read service (lib/declaration-status.ts).
          const fetched = await fetchDeclarationView(
            resolved.auth,
            { view: 'beslutat', companyId: ctx.companyId, userId: ctx.userId, redovisare, redovisningsperiod },
            ctx.log,
          )
          if (!fetched.ok) {
            return NextResponse.json(
              { error: fetched.failure.error, code: fetched.failure.code },
              { status: fetched.failure.http_status },
            )
          }

          // A beslut means Skatteverket has processed the filing: confirm
          // the period's moms deadline (terminal state).
          if (fetched.body) {
            await completeVatDeadlineFromRequest(request, ctx, 'confirmed')
          }

          return NextResponse.json({ data: fetched.body })
        } catch (err) {
          return handleSkvError(err)
        }
      },
    },
    // ══════════════════════════════════════════════════════════════
    // AGI (Arbetsgivardeklaration) routes
    //
    // AGI submission is XML, not JSON. We feed agi_declarations.xml_content
    // (built by lib/salary/agi/xml-generator.ts, regenerated from current data
    // before every submit while unfiled) to POST /underlag, then poll
    // kontrollresultat, save into Eget utrymme, and return a Mina Sidor
    // signing link via skapaGranskningsunderlag. After the user signs we
    // observe the kvittenser endpoint to record kvittensnummer/signeradTid.
    //
    // The route surface mirrors the conceptual flow rather than the literal
    // SKV endpoints so the frontend stays simple. Two SKV APIs are involved:
    // inlamning (XML ingest + JSON status) and hanteraredovisningsperiod
    // (kvittenser + las/lasUpp). The agi-client encapsulates both.
    // ══════════════════════════════════════════════════════════════

    // ── AGI: Skicka in underlag (step 1 of the chain) ───────────────
    // Body: { salaryRunId }. The panel's advanced "Skicka in underlag":
    // submitAgiUnderlag (lib/agi-submit.ts), the first step of the one-click
    // chain: refresh and POST the XML, poll kontrollresultat with the panel's
    // patience, mark the run's declaration rejected on a refusal at kontroll.
    // Answers { data: { inlamningId, kontrollrapport, underlag_regenerated? } }
    // or { error, code, details } (details.kontrollrapport on a refusal at
    // kontroll). underlag_regenerated: true when the stored XML was replaced
    // before the POST; absent when it was unchanged.
    {
      method: 'POST',
      path: '/agi/submit',
      handler: async (request: Request, ctx: ExtensionContext) => {
        const blocked = await requireSkvCapability(ctx)
        if (blocked) return blocked
        const roleBlocked = await requireSkvWriteRole(ctx)
        if (roleBlocked) return roleBlocked
        try {
          const salaryRunId = await readSalaryRunId(request)
          if (!salaryRunId) {
            return NextResponse.json({ error: 'Saknar parameter: salaryRunId' }, { status: 400 })
          }
          // 'agi/submit' with outcome 'ok' is read by the migration-reset
          // guard; the transport writes the row.
          const result = await submitAgiUnderlag(ctx.supabase, ctx.userId, ctx.companyId, ctx.settings, salaryRunId, {
            extraPolls: 7,
            pollIntervalMs: 1000,
          })
          if (!result.ok) {
            if (result.code === 'SKATTEVERKET_SUBMIT_REJECTED') {
              ctx.log.error('AGI underlag refused', { status: result.httpStatus, kod: result.skvKod })
            }
            return agiStepFailureResponse(result)
          }
          return NextResponse.json({
            data: {
              inlamningId: result.inlamningId,
              kontrollrapport: result.kontrollrapport,
              ...(result.underlagRegenerated ? { underlag_regenerated: true } : {}),
            },
          })
        } catch (err) {
          return handleSkvError(err)
        }
      },
    },

    // ── AGI: Skicka för signering (the whole chain) ─────────────────
    // Body: { salaryRunId }. The panel's one-click "Skicka för signering":
    // submitAgiChain (lib/agi-submit.ts), the chain MCP gnubok_agi_submit
    // runs at approval, so both doors submit, poll, lock and flip the run's
    // declaration alike. Answers { data: { signing_url, tillstand, period,
    // underlag_regenerated? } } or { error, code, details }
    // (details.kontrollrapport on a refusal at kontroll). The XML is
    // (re)generated first (underlag_regenerated: true when that replaced the
    // stored one); nothing is filed here.
    {
      method: 'POST',
      path: '/agi/send-for-signing',
      handler: async (request: Request, ctx: ExtensionContext) => {
        const blocked = await requireSkvCapability(ctx)
        if (blocked) return blocked
        const roleBlocked = await requireSkvWriteRole(ctx)
        if (roleBlocked) return roleBlocked
        try {
          const salaryRunId = await readSalaryRunId(request)
          if (!salaryRunId) {
            return NextResponse.json({ error: 'Saknar parameter: salaryRunId' }, { status: 400 })
          }
          // The panel's own patience: up to eight kontroll reads a second apart.
          const result = await submitAgiChain(ctx.supabase, ctx.userId, ctx.companyId, ctx.settings, salaryRunId, {
            extraPolls: 7,
            pollIntervalMs: 1000,
          })
          if (!result.ok) return agiStepFailureResponse(result)
          return NextResponse.json({
            data: {
              signing_url: result.signingUrl,
              tillstand: result.tillstand,
              period: result.period,
              ...(result.underlagRegenerated ? { underlag_regenerated: true } : {}),
            },
          })
        } catch (err) {
          return handleSkvError(err)
        }
      },
    },

    // ── AGI: Skapa signeringslänk (step 2 of the chain) ─────────────
    // Body: { salaryRunId }. The panel's advanced "Skapa signeringslänk",
    // after "Skicka in underlag": createAgiSigningLink (lib/agi-submit.ts),
    // the second step of the one-click chain. skapaGranskningsunderlag with
    // the period locked, the link persisted for a later visit, and the run's
    // own declaration flipped to pending_signature. Answers
    // { data: { link, tillstand } } or { error, code }.
    {
      method: 'POST',
      path: '/agi/granskningsunderlag',
      handler: async (request: Request, ctx: ExtensionContext) => {
        const roleBlocked = await requireSkvWriteRole(ctx)
        if (roleBlocked) return roleBlocked
        try {
          const salaryRunId = await readSalaryRunId(request)
          if (!salaryRunId) {
            return NextResponse.json({ error: 'Saknar parameter: salaryRunId' }, { status: 400 })
          }
          const target = await agiRunTarget(ctx.supabase, ctx.companyId, salaryRunId)
          const result = await createAgiSigningLink(ctx.supabase, ctx.userId, ctx.companyId, ctx.settings, target)
          if (!result.ok) return agiStepFailureResponse(result)
          return NextResponse.json({ data: { link: result.signingUrl, tillstand: result.tillstand } })
        } catch (err) {
          return handleSkvError(err)
        }
      },
    },

    // ── AGI: Hämta kvittenser (after user signs) ────────────────────
    // Query: ?arbetsgivare=...&period=YYYYMM
    // Returns the kvittenser array. While the user has not yet signed the
    // array is empty; after signing it carries uuidKvittens/signeradAv/-Tid.
    {
      method: 'GET',
      path: '/agi/kvittenser',
      handler: async (request: Request, ctx: ExtensionContext) => {
        try {
          const url = new URL(request.url)
          const arbetsgivare = url.searchParams.get('arbetsgivare')
          const period = url.searchParams.get('period')
          if (!arbetsgivare || !period) {
            return NextResponse.json(
              { error: 'Saknar parametrar: arbetsgivare, period' },
              { status: 400 },
            )
          }

          const result = await agiGetKvittenser(
            { mode: 'user', supabase: ctx.supabase, userId: ctx.userId, companyId: ctx.companyId },
            arbetsgivare,
            period,
            { companyId: ctx.companyId, userId: ctx.userId }
          )
          if (!result.ok) {
            return NextResponse.json(
              { error: result.error, code: result.body?.kod },
              { status: result.status },
            )
          }

          // The receipt of the period's current declaration, once it has
          // one; the panel reads it instead of the raw list, which also holds
          // earlier filings' receipts (a correction awaiting signature lists
          // only the original's).
          let declarationKvittensnummer: string | null = null
          if (newestAgiKvittens(result.data.kvittenser)) {
            const periodYear = parseInt(period.slice(0, 4))
            const periodMonth = parseInt(period.slice(4, 6))

            // Every receipt listed for the period is kept first
            // (agi-kvittens-history.ts): the period's declaration below
            // follows the newest, and a correction's must not cost the
            // original filing its receipt.
            const recorded = await recordAgiKvittenser(
              ctx.supabase,
              ctx.companyId,
              { year: periodYear, month: periodMonth },
              result.data.kvittenser,
              'interactive',
            )
            if (!recorded.ok) {
              ctx.log.warn('kvittenser read but not recorded', {
                companyId: ctx.companyId, period, message: recorded.error,
              })
            }

            // Pin the receipt to the most recent declaration for this period
            // so a correction chain doesn't get its kvittens written onto a
            // superseded row.
            // salary_run_ids only where a declaration can have it (several
            // runs in one month): elsewhere the read is the one it always was.
            const latestRead = isSalaryExtraRunsEnabled(ctx.companyId)
              ? await ctx.supabase
                  .from('agi_declarations')
                  .select('id, salary_run_id, salary_run_ids, status')
                  .eq('company_id', ctx.companyId)
                  .eq('period_year', periodYear)
                  .eq('period_month', periodMonth)
                  .order('created_at', { ascending: false })
                  .limit(1)
                  .maybeSingle()
              : await ctx.supabase
                  .from('agi_declarations')
                  .select('id, salary_run_id, status')
                  .eq('company_id', ctx.companyId)
                  .eq('period_year', periodYear)
                  .eq('period_month', periodMonth)
                  .order('created_at', { ascending: false })
                  .limit(1)
                  .maybeSingle()
            // An unread declaration is not "no declaration": that branch moves
            // the period's state to signed and leaves the declaration unfiled.
            // The receipts above are stored with ignoreDuplicates, so the
            // panel's next check stores nothing twice.
            if (latestRead.error) throw dbError(latestRead.error, 'agi_declarations read failed')
            const latest = latestRead.data as {
              id: string
              salary_run_id: string | null
              salary_run_ids?: string[] | null
              status: string
            } | null

            // The declaration's own receipt, never an earlier filing's of the
            // month (declarationKvittens): the same pick the cron makes.
            const own = await declarationKvittens(
              ctx.supabase,
              ctx.companyId,
              (latest?.salary_run_id as string | null) ?? null,
              result.data.kvittenser,
            )
            if (!own.ok) {
              ctx.log.warn('kvittenser read but the declaration\'s own could not be resolved', {
                companyId: ctx.companyId, period, message: own.error,
              })
            }
            const kvittens = own.ok ? own.kvittens : null
            declarationKvittensnummer = kvittens?.uuidKvittens ?? null

            if (!kvittens) {
              // Every receipt listed belongs to an earlier filing of the month:
              // the declaration is not signed yet, so nothing moves.
            } else if (latest?.id && AGI_UNFILED_STATUSES.includes(latest.status as string)) {
              // First receipt for this declaration. This check is what fires
              // when the user comes back from signing, so it is usually the
              // FIRST observer of the kvittens, and it used to promote the row
              // with its own inline update: no compare-and-set, no deadline
              // confirmation. The background runs only revisit
              // pending_signature rows, so a filing recorded here kept its AGI
              // deadline open forever. It now goes through the same promotion
              // as the cron and the post-connect refresh: one claim, and the
              // side effects (salary_runs.agi_submitted_at from signeradTid,
              // cache cleanup, deadline confirmation) run exactly once, by
              // whichever path wins. submitted_by is the operator who ran the
              // check; the BankID signer is kvittens.signeradAv, preserved in
              // response_data (BFL 5 kap 6§). No email: the user is looking at
              // the panel, which shows the receipt (served from the declaration
              // once the in-flight cache is gone, #1597).
              const outcome = await promoteAgiDeclaration(
                ctx.supabase,
                {
                  id: latest.id as string,
                  company_id: ctx.companyId,
                  salary_run_id: (latest.salary_run_id as string | null) ?? null,
                  period_year: periodYear,
                  period_month: periodMonth,
                },
                kvittens,
                {
                  reconciledBy: 'interactive',
                  submittedBy: ctx.userId,
                  notifyUserId: null,
                  fromStatuses: AGI_UNFILED_STATUSES,
                },
              )
              if (outcome.status === 'error') {
                ctx.log.warn('kvittens observed but the declaration was not updated', {
                  companyId: ctx.companyId, period, message: outcome.error,
                })
              }
            } else {
              // No declaration row, or one that already carries a receipt (a
              // correction filed on a submitted period): the period's state
              // moves to the newest receipt; every earlier one stays in
              // agi_kvittenser.
              await ctx.settings.set(
                `agi_submission_${period}`,
                JSON.stringify({
                  status: 'signed',
                  arbetsgivare,
                  period,
                  kvittensnummer: kvittens.uuidKvittens,
                  signeradAv: kvittens.signeradAv,
                  signeradTid: kvittens.signeradTid,
                  updatedAt: new Date().toISOString(),
                }),
              )

              // The presence of `uuidKvittens` confirms SKV signed and accepted
              // the AGI. signeradTid is the precise signing moment; if SKV
              // omits it we fall back to reconciliation time + warn so the
              // discrepancy is investigable. Leaving NULL would hide that the
              // filing occurred at all, which itself misstates the behandlings-
              // historik (BFNAR 2013:2 kap 8 / BFL 5 kap 6§).
              const submittedAt = kvittens.signeradTid || new Date().toISOString()
              if (!kvittens.signeradTid) {
                ctx.log.warn('kvittens missing signeradTid; using reconciliation time', {
                  companyId: ctx.companyId, period, uuidKvittens: kvittens.uuidKvittens,
                })
              }
              // The declaration already carries a receipt: replace it only
              // once every receipt is kept, so the one it carries now is
              // never lost.
              if (latest?.id && recorded.ok) {
                // submitted_by is the auth.users UUID we have on hand (the
                // operator who polled the kvittens endpoint). The actual
                // BankID signer is identified by kvittens.signeradAv (a
                // personnummer string), which we preserve in response_data
                // alongside the rest of the receipt: that's the legally
                // load-bearing audit record per BFL 5 kap 6§.
                await ctx.supabase
                  .from('agi_declarations')
                  .update({
                    status: 'submitted',
                    kvittensnummer: kvittens.uuidKvittens,
                    submitted_at: submittedAt,
                    submitted_by: ctx.userId,
                    response_data: {
                      signeradAv: kvittens.signeradAv ?? null,
                      signeradTid: kvittens.signeradTid ?? null,
                      uuidKvittens: kvittens.uuidKvittens,
                      arbetsgivare: kvittens.arbetsgivare ?? null,
                      period: kvittens.period ?? null,
                      underlag: kvittens.underlag ?? null,
                    },
                  })
                  .eq('id', latest.id)

                // Every run a month summed over several runs covers.
                const filedIds = filedRunIds(
                  (latest.salary_run_id as string | null) ?? null,
                  latest.salary_run_ids as string[] | null | undefined,
                )
                if (filedIds.length > 1) {
                  await ctx.supabase
                    .from('salary_runs')
                    .update({ agi_submitted_at: submittedAt })
                    .in('id', filedIds)
                    .eq('company_id', ctx.companyId)
                } else if (latest.salary_run_id) {
                  await ctx.supabase
                    .from('salary_runs')
                    .update({ agi_submitted_at: submittedAt })
                    .eq('id', latest.salary_run_id)
                    .eq('company_id', ctx.companyId)
                }
              }
            }
          }

          return NextResponse.json({ data: { ...result.data, declarationKvittens: declarationKvittensnummer } })
        } catch (err) {
          if (isApigwClientRefusal(err)) {
            // Skatteverket's gateway refuses the APIGW client for the hantera
            // API (#2226). The thrown message is operator guidance (env var,
            // Utvecklarportalen): nothing the person filing an AGI can act on.
            // Same 403 as before, now with a code the panel maps to its own
            // copy, so the UI can stop claiming it is waiting for a signature
            // it has no way to see.
            return NextResponse.json(
              { error: AGI_KVITTENS_UNAVAILABLE_MESSAGE, code: 'KVITTENS_UNAVAILABLE' },
              { status: 403 },
            )
          }
          return handleSkvError(err)
        }
      },
    },

    // ── AGI: Lås upp period ─────────────────────────────────────────
    {
      method: 'POST',
      path: '/agi/lasUpp',
      handler: async (request: Request, ctx: ExtensionContext) => {
        const roleBlocked = await requireSkvWriteRole(ctx)
        if (roleBlocked) return roleBlocked
        try {
          const url = new URL(request.url)
          const arbetsgivare = url.searchParams.get('arbetsgivare')
          const period = url.searchParams.get('period')
          if (!arbetsgivare || !period) {
            return NextResponse.json(
              { error: 'Saknar parametrar: arbetsgivare, period' },
              { status: 400 },
            )
          }
          const result = await agiLasUppPeriod(ctx.supabase, ctx.userId, ctx.companyId, arbetsgivare, period)
          if (!result.ok) {
            return NextResponse.json(
              { error: result.error, code: result.body?.kod },
              { status: result.status },
            )
          }
          // Unlocking abandons the granskningsunderlag, so the locally-cached
          // `awaiting_signing` record no longer reflects SKV: the signing link
          // it carries points at a released draft. Clear it so the panel drops
          // back to the pre-submission state instead of stranding the user on a
          // stale "redo att signeras" box.
          await ctx.settings.clear(`agi_submission_${period}`)
          return NextResponse.json({ data: result.data })
        } catch (err) {
          return handleSkvError(err)
        }
      },
    },

    // ── AGI: Local submission tracking (UI helper) ──────────────────
    // Returns the locally-cached submission state (inlamningId, signing link,
    // kvittensnummer if seen). When the kvittens reconciliation (cron or
    // post-connect refresh) has already promoted the declaration it deletes
    // that cache, so the receipt is served from agi_declarations instead:
    // kvittensnummer, signeradAv and signeradTid must be visible regardless
    // of which path fetched them (#1597). Pure read; never calls Skatteverket.
    {
      method: 'GET',
      path: '/agi/status',
      handler: async (request: Request, ctx: ExtensionContext) => {
        const url = new URL(request.url)
        const period = url.searchParams.get('period')
        if (!period) return NextResponse.json({ error: 'Saknar parameter: period' }, { status: 400 })

        const statusJson = await ctx.settings.get<string>(`agi_submission_${period}`)
        const data = await readAgiSubmissionStatus(ctx.supabase, ctx.companyId, period, statusJson)
        return NextResponse.json({ data })
      },
    },

    // ══════════════════════════════════════════════════════════════
    // Inkomstdeklaration 2-4 routes (INK2, INK3)
    //
    // Hidden until SKATTEVERKET_INKOMSTDEKLARATION_API_BASE_URL names the
    // API's base URL and, on the hosted app, the company is switched on for it
    // (incomeTaxApiAvailable): every route answers 404 until then. The calls,
    // and what each of Skatteverket's answers means, are in
    // lib/income-tax-client.ts.
    // ══════════════════════════════════════════════════════════════

    // ── Income tax: the year as the INK2 page shows it ──────────────
    // Query: fiscal_period_id. Answers { data: { raTom, form, stored,
    // upload } }: what Skatteverket last said about the year
    // (lib/income-tax-status.ts) and the year's uploads
    // (lib/income-tax-submissions.ts), without a call to Skatteverket. Its
    // 404 while the API is off is how the page knows to show nothing.
    {
      method: 'GET',
      path: '/income-tax/overview',
      handler: async (request: Request, ctx: ExtensionContext) => {
        if (!incomeTaxApiAvailable(ctx.companyId)) return incomeTaxApiOffResponse()
        const fiscalPeriodId = new URL(request.url).searchParams.get('fiscal_period_id') ?? ''
        if (!isUuid(fiscalPeriodId)) {
          return NextResponse.json(
            { error: 'Ange räkenskapsåret (fiscal_period_id).', code: 'VALIDATION_ERROR' },
            { status: 400 },
          )
        }

        try {
          const year = await readIncomeTaxYear(ctx, fiscalPeriodId)
          if (!year.ok) return year.response
          const incomeTaxYear = incomeTaxYearOf(year, fiscalPeriodId)
          const stored = await keptIncomeTaxStatus(ctx, incomeTaxYear)
          return NextResponse.json({
            data: {
              raTom: year.raTom,
              form: year.form,
              stored,
              upload: await incomeTaxUploadOverview(ctx, incomeTaxYear, stored),
            },
          })
        } catch (err) {
          return handleSkvError(err)
        }
      },
    },

    // ── Income tax: status at Skatteverket ──────────────────────────
    // Query: fiscal_period_id. Answers { data: { raTom, form, current,
    // statuses, checkedAt } }: every räkenskapsår Skatteverket lists for the
    // company, and the one ending on this year's last day (null when not
    // listed). Read on a member's own BankID token, the caller's when they
    // have one, as the other company reads are (#1673): no ombud role is
    // asked for. The answer for the year is kept (recordIncomeTaxStatus),
    // and a return Skatteverket has received ticks off the year's deadline.
    {
      method: 'GET',
      path: '/income-tax/status',
      handler: async (request: Request, ctx: ExtensionContext) => {
        if (!incomeTaxApiAvailable(ctx.companyId)) return incomeTaxApiOffResponse()
        const fiscalPeriodId = new URL(request.url).searchParams.get('fiscal_period_id') ?? ''
        if (!isUuid(fiscalPeriodId)) {
          return NextResponse.json(
            { error: 'Ange räkenskapsåret (fiscal_period_id).', code: 'VALIDATION_ERROR' },
            { status: 400 },
          )
        }

        try {
          const year = await readIncomeTaxYear(ctx, fiscalPeriodId)
          if (!year.ok) return year.response

          const resolved = await resolveUserReadAuth(ctx.supabase, ctx.companyId, { userId: ctx.userId })
          if (!resolved.ok) return readAuthFailureResponse(resolved.reason)

          const outcome = await getIncomeTaxStatuses(resolved.auth, year.idPers, {
            companyId: ctx.companyId,
            userId: ctx.userId,
          })
          if (!outcome.ok) {
            return NextResponse.json({ error: outcome.messageSv, code: 'SKATTEVERKET_API_ERROR' }, { status: 502 })
          }
          const checked = {
            raTom: year.raTom,
            form: year.form,
            current: statusForYear(outcome.statuses, year.raTom),
            checkedAt: new Date().toISOString(),
          }
          await recordIncomeTaxStatus(ctx, fiscalPeriodId, checked)
          return NextResponse.json({ data: { ...checked, statuses: outcome.statuses } })
        } catch (err) {
          return handleSkvError(err)
        }
      },
    },

    // ── Income tax: send to Skatteverket ────────────────────────────
    // Body: { fiscal_period_id, confirmed? }. Builds the year's INK2 or
    // INK3 as XBRL from the books and puts it in the company's eget utrymme on the
    // caller's own BankID token (lib/income-tax-upload.ts). Nothing is filed:
    // a behörig företrädare signs it on Mina sidor through the deep link.
    // Answers { data: { outcome: 'saved', signingUrl, mottaget } }, or
    // { error, code, outcome, errors?, opensOn? } with what Skatteverket's
    // answer means and whether anything was saved (Allmänna villkor
    // Inkomstdeklaration 2-4 avsnitt 8).
    //
    // Before anything is sent (lib/income-tax-send-check.ts): 422 for figures
    // that cannot be filed, a year that has not ended and a result not
    // carried into eget kapital; then 409 with { confirm: { filed, warnings } }
    // for a return Skatteverket already has (another signature files again,
    // and after the slutskattebesked it is a begäran om omprövning,
    // Tjänstebeskrivning v1.04, 1.3 and 2.3), for a status that could not be
    // read, and for the declaration's own warnings, until the caller sends
    // them back as `confirmed`.
    {
      method: 'POST',
      path: '/income-tax/upload',
      handler: async (request: Request, ctx: ExtensionContext) => {
        if (!incomeTaxApiAvailable(ctx.companyId)) return incomeTaxApiOffResponse()
        const blocked = await requireSkvCapability(ctx)
        if (blocked) return blocked
        const roleBlocked = await requireSkvWriteRole(ctx)
        if (roleBlocked) return roleBlocked

        const parsed = IncomeTaxUploadSchema.safeParse(await request.json().catch(() => null))
        if (!parsed.success) {
          return NextResponse.json(
            { error: 'Ange räkenskapsåret (fiscal_period_id).', code: 'VALIDATION_ERROR' },
            { status: 400 },
          )
        }

        try {
          const { fiscal_period_id: fiscalPeriodId, confirmed } = parsed.data
          const year = await readIncomeTaxYear(ctx, fiscalPeriodId)
          if (!year.ok) return year.response
          const running = yearNotEndedSv(year.raTom, todayIsoStockholm())
          if (running) return incomeTaxNotReadyResponse(running)

          const contact = await readFilerContact(ctx)
          if (!contact) {
            return NextResponse.json(
              { error: INCOME_TAX_CONTACT_MISSING_SV, code: 'INCOME_TAX_CONTACT_MISSING' },
              { status: 422 },
            )
          }

          const incomeTaxYear = incomeTaxYearOf(year, fiscalPeriodId)
          const underlag = await buildIncomeTaxUnderlag(ctx, incomeTaxYear)
          const unfinished = resultNotCarriedSv(underlag.check)
          if (unfinished) return incomeTaxNotReadyResponse(unfinished)

          const questions = openSendQuestions(
            { filed: filedQuestion(await statusBeforeUpload(ctx, incomeTaxYear)), warnings: underlag.check.warnings },
            confirmed,
          )
          if (questions) return incomeTaxQuestionsResponse(questions)

          const result = await uploadIncomeTaxReturn(ctx, incomeTaxYear, underlag, {
            namn: underlag.companyName,
            kontaktperson: contact.name,
            epost: contact.email,
          })
          return incomeTaxUploadResponse(result)
        } catch (err) {
          const refused = incomeTaxXbrlRefusal(err)
          if (refused) return refused
          return handleSkvError(err)
        }
      },
    },

    // ══════════════════════════════════════════════════════════════
    // Skattekonto routes (read-only balance + transactions)
    // ══════════════════════════════════════════════════════════════

    // ── Saldo (cached snapshot) ────────────────────────────────────
    // Returns the most recent saldoResponse cached in extension_data.
    // The dashboard uses this for repeated renders without hitting SKV.
    // Force a refresh by calling POST /skattekonto/sync first.
    {
      method: 'GET',
      path: '/skattekonto/saldo',
      handler: async (_request: Request, ctx: ExtensionContext) => {
        // The Skattekonto page keys its "inte anslutet" empty state off a 401
        // NOT_CONNECTED from this route. Without this check, a company that
        // never connected rendered the connected-but-unsynced view because
        // the snapshot read below always answered 200 (with null data), and
        // "Synkronisera nu" then died on a behorighet error at SKV.
        //
        // "Connected" means the COMPANY has a token row (any member's) or a
        // verified system grant, not that the caller personally pressed
        // Anslut: the snapshot and the transactions belong to the company
        // (#1673). A row already flagged needs_reconsent still counts as
        // connected here so the stale snapshot stays visible; the sync route
        // is what surfaces the reconnect prompt.
        const resolved = await resolveCompanyReadAuth(ctx)
        if (!resolved.ok && resolved.reason === 'no_token') {
          return readAuthFailureResponse('no_token')
        }
        const snapshot = await ctx.settings.get<SkattekontoBalanceSnapshot>(SKATTEKONTO_BALANCE_SNAPSHOT_KEY)
        const lastSyncedAt = await ctx.settings.get<string>(SKATTEKONTO_LAST_SYNCED_AT_KEY)
        // What has to be paid in, the answer Hem shows. The page makes a
        // bank-app code of it, so a failed read answers null, never an amount
        // that leaves out the saldo or a payment on its way.
        const paymentDue = snapshot
          ? await listSkattekontoPaymentDue(ctx.supabase, ctx.companyId, undefined, { failClosed: true }).catch((error) => {
              log.warn('skattekonto payment due read failed', {
                companyId: ctx.companyId,
                error: error instanceof Error ? error.message : String(error),
              })
              return null
            })
          : null
        return NextResponse.json({
          data: snapshot?.saldo ?? null,
          fetchedAt: snapshot ? new Date(snapshot.fetchedAt).toISOString() : null,
          lastSyncedAt: lastSyncedAt ?? null,
          payment_due: paymentDue,
        })
      },
    },

    // ── Transaktioner (from local table) ───────────────────────────
    // Returns booked + upcoming transactions for the active company.
    // Optional `from` query filters tidigare on transaktionsdatum >= from.
    // Ignored rows (is_ignored) are excluded from the work buckets and only
    // reported as `ignored_count`; pass `include_ignored=1` to also get the
    // rows themselves (the "Ignorerade" band). Never silently dropped.
    // `opening_balance_date` is the date of the ingående balans on the
    // skattekonto account (null without one): the pages read the open rows
    // with it (lib/skatteverket/skattekonto-open-rows.ts). `in_books` false:
    // the company keeps its skattekonto outside the books
    // (lib/company/skattekonto-in-books.ts), so no row is work.
    {
      method: 'GET',
      path: '/skattekonto/transaktioner',
      handler: async (request: Request, ctx: ExtensionContext) => {
        const url = new URL(request.url)
        const from = url.searchParams.get('from')
        const includeIgnoredParam = url.searchParams.get('include_ignored')
        const includeIgnored =
          includeIgnoredParam === '1' || includeIgnoredParam === 'true'

        // Read at once, none needs another:
        //   * the rows on Skatteverket's side (a Kronofogden-only row is no
        //     event here, whereSkatteverketRow), paged with id as the unique
        //     tiebreaker: past 1,000 rows the oldest fell out of every bucket;
        //   * whether the books run the skattekonto at all
        //     (lib/company/skattekonto-in-books.ts). Outside them the rows
        //     are shown as they stand at Skatteverket: no row is work, so no
        //     booking or match suggestion and no opening balance to read;
        //   * the skattekonto's ledger account (1630, or 2012 for an enskild
        //     firma that runs it there): the suggestions below and the
        //     page's labels use it.
        let rows: StoredSkattekontoTransaction[]
        let inBooks: boolean
        let skattekontoAccount: SkattekontoLedgerAccount
        try {
          ;[rows, inBooks, skattekontoAccount] = await Promise.all([
            fetchAllRows<StoredSkattekontoTransaction>(({ from: rangeFrom, to: rangeTo }) => {
              let query = whereSkatteverketRow(
                ctx.supabase
                  .from('skattekonto_transactions')
                  .select('*')
                  .eq('company_id', ctx.companyId),
              )
                .order('transaktionsdatum', { ascending: false })
                .order('id', { ascending: true })

              if (from) query = query.gte('transaktionsdatum', from)

              return query.range(rangeFrom, rangeTo)
            }),
            readSkattekontoInBooksOrDefault(ctx.supabase, ctx.companyId, (error) =>
              log.warn('skattekonto in-books read failed; rows show as work', {
                companyId: ctx.companyId,
                error: error instanceof Error ? error.message : String(error),
              }),
            ),
            resolveSkattekontoAccount(ctx.supabase, ctx.companyId),
          ])
        } catch (error) {
          log.error('skattekonto list read failed', toError(error))
          return NextResponse.json({ error: thrownRefusal(error).error }, { status: 500 })
        }

        const today = todayIsoStockholm()
        const { booked, overdue, upcoming, ignored } = splitTransactions(rows, today)

        if (!inBooks) {
          return NextResponse.json({
            data: {
              booked,
              overdue,
              upcoming,
              ignored_count: ignored.length,
              ...(includeIgnored ? { ignored } : {}),
              skattekonto_account: skattekontoAccount,
              opening_balance_date: null,
              in_books: false,
            },
          })
        }

        // The date of the ingående balans on the skattekonto account: an
        // unbooked row dated before it is carried by the IB and is no work
        // (isOpenSkattekontoRow, crm#2010). Read only when such a row can
        // exist. Unreadable: null, so every unbooked row shows as work.
        const readOpeningBalanceDate = async (): Promise<string | null> => {
          if (booked.length === 0) return null
          try {
            return await readSkattekontoOpeningDate(ctx.supabase, ctx.companyId, {
              account: skattekontoAccount,
              through: today,
            })
          } catch (error) {
            log.warn('skattekonto opening balance read failed; every unbooked row shows as work', {
              companyId: ctx.companyId,
              error: error instanceof Error ? error.message : String(error),
            })
            return null
          }
        }

        const [suggestions, withBookingSuggestions, openingBalanceDate] = await Promise.all([
          // Enrich obokförda rader with a single-best-candidate suggestion.
          // Only attached when there's exactly one match: avoids the UI
          // confidently pointing at the wrong verifikat.
          findMatchSuggestionsBulk(
            ctx.supabase,
            ctx.companyId,
            booked.map(r => ({
              id: r.id,
              transaktionsdatum: r.transaktionsdatum,
              transaktionstext: r.transaktionstext,
              belopp_skatteverket: Number(r.belopp_skatteverket),
              journal_entry_id: r.journal_entry_id,
            })),
            skattekontoAccount,
          ),
          // Deterministic booking suggestion per unbooked row (one hoisted
          // rules fetch): the UI shows what "Bokför" will do and uses it to
          // decide bulk-booking eligibility.
          attachBookingSuggestions(ctx.supabase, ctx.companyId, booked, skattekontoAccount),
          readOpeningBalanceDate(),
        ])

        const bookedEnriched = withBookingSuggestions.map(r => ({
          ...r,
          match_suggestion: suggestions.get(r.id) ?? null,
        }))

        return NextResponse.json({
          data: {
            booked: bookedEnriched,
            overdue,
            upcoming,
            ignored_count: ignored.length,
            ...(includeIgnored ? { ignored } : {}),
            skattekonto_account: skattekontoAccount,
            opening_balance_date: openingBalanceDate,
            in_books: true,
          },
        })
      },
    },

    // ── Manual sync ────────────────────────────────────────────────
    // Pulls fresh saldo + transactions from Skatteverket and upserts.
    {
      method: 'POST',
      path: '/skattekonto/sync',
      handler: async (_request: Request, ctx: ExtensionContext) => {
        const blocked = await requireSkvCapability(ctx)
        if (blocked) return blocked
        try {
          // Any member may trigger a sync on the company's connection: the
          // resolved auth carries the token OWNER's userId, so the refresh
          // writes back to their row, never to the caller's (#1673). A row
          // flagged needs_reconsent cannot heal on its own, so answer the
          // reconnect prompt directly instead of burning a refresh call.
          // Shared with the v1 operation skattekonto.sync (lib/core-actions.ts).
          const result = await runSkattekontoSync(ctx)
          if (!result.ok) return skvActionFailureResponse(result)
          return NextResponse.json({ data: result.data })
        } catch (err) {
          return handleSkvError(err)
        }
      },
    },

    // ── Bokför several rows → committed verifikat per row ─────────
    // Draft + commit per id, server-side, so a successful row lands as a
    // posted verifikat with no orphan drafts. Row failures never abort the
    // loop: the response carries per-row results plus a summary for one
    // aggregate toast. Also serves the inline single-row flow (ids: [id]).
    {
      method: 'POST',
      path: '/skattekonto/transaktioner/bokfor-batch',
      handler: async (request: Request, ctx: ExtensionContext) => {
        let parsedBody: unknown
        try {
          parsedBody = await request.json()
        } catch {
          // A body that is not JSON is answered as a 400.
          return NextResponse.json({ error: 'Ogiltig JSON i förfrågan.' }, { status: 400 })
        }

        const parsed = SkattekontoBokforBatchSchema.safeParse(parsedBody)
        if (!parsed.success) {
          const missingReason = parsed.error.issues.some((i) => i.message === 'duplicate_reason')
          return NextResponse.json(
            {
              error: missingReason
                ? 'Ange varför händelsen ska bokföras fast bokföringen redan innehåller den (duplicate_reason).'
                : 'Ogiltiga parametrar: ids måste vara en lista med 1-200 transaktions-id.',
            },
            { status: 400 },
          )
        }

        // Dedupe: a repeated id would just burn an ALREADY_BOOKED failure
        // on its second pass.
        const ids = [...new Set(parsed.data.ids)]

        try {
          const result = await bokforSkattekontoTransactionsBatch(
            ctx.supabase,
            ctx.companyId,
            ctx.userId,
            ids,
            {
              ...(parsed.data.voucher_series ? { voucherSeries: parsed.data.voucher_series } : {}),
              allowDuplicateIds: parsed.data.allow_duplicate_ids ?? [],
              ...(parsed.data.allow_duplicate_ids?.length ? { duplicateReason: parsed.data.duplicate_reason } : {}),
            },
          )
          return NextResponse.json({ data: result })
        } catch (err) {
          return handleSkvError(err)
        }
      },
    },

    // ── Bokför one row → draft journal entry ──────────────────────
    // Creates a DRAFT verifikat in /bookkeeping for the user to review
    // and commit. The skattekonto_transactions row is linked via
    // journal_entry_id so the UI can show "Bokförd" status.
    {
      method: 'POST',
      path: '/skattekonto/transaktioner/:id/bokfor',
      handler: async (request: Request, ctx: ExtensionContext) => {
        // Extract :id from the catch-all dispatcher's path-param convention
        // (`_id` query string, set in app/api/extensions/ext/[...path]/route.ts).
        const url = new URL(request.url)
        const id = url.searchParams.get('_id')
        if (!id) {
          return NextResponse.json({ error: 'Saknar transaktions-id' }, { status: 400 })
        }

        // Optional body { allow_duplicate: true, duplicate_reason }: draft
        // even though the ledger already holds the event, for the stated
        // reason the verifikat notes carry. No body (the historical call)
        // keeps the guard on.
        const rawBody = await request.text().catch(() => '')
        let duplicateReason: string | null = null
        let voucherSeries: string | undefined
        if (rawBody.trim()) {
          let body: unknown
          try {
            body = JSON.parse(rawBody)
          } catch {
            // A body that is not JSON is answered as a 400.
            return NextResponse.json({ error: 'Ogiltig JSON i förfrågan.' }, { status: 400 })
          }
          const fields = (body ?? {}) as { allow_duplicate?: unknown; duplicate_reason?: unknown; voucher_series?: unknown }
          if (fields.allow_duplicate !== undefined && typeof fields.allow_duplicate !== 'boolean') {
            return NextResponse.json(
              { error: 'Ogiltiga parametrar: allow_duplicate måste vara true eller false.' },
              { status: 400 },
            )
          }
          if (
            fields.duplicate_reason !== undefined &&
            (typeof fields.duplicate_reason !== 'string' || fields.duplicate_reason.length > DUPLICATE_REASON_MAX_LENGTH)
          ) {
            return NextResponse.json(
              { error: `Ogiltiga parametrar: duplicate_reason måste vara en text på högst ${DUPLICATE_REASON_MAX_LENGTH} tecken.` },
              { status: 400 },
            )
          }
          if (fields.voucher_series !== undefined && (typeof fields.voucher_series !== 'string' || !/^[A-Z]$/.test(fields.voucher_series))) {
            return NextResponse.json(
              { error: 'Ogiltiga parametrar: voucher_series måste vara en bokstav A-Z.' },
              { status: 400 },
            )
          }
          voucherSeries = fields.voucher_series
          if (fields.allow_duplicate === true) {
            duplicateReason = normaliseDuplicateReason(fields.duplicate_reason)
            if (!duplicateReason) {
              return NextResponse.json(
                { error: 'Ange varför händelsen ska bokföras fast bokföringen redan innehåller den (duplicate_reason).' },
                { status: 400 },
              )
            }
          }
        }

        try {
          const entry = await bokforSkattekontoTransaction(
            ctx.supabase,
            ctx.companyId,
            ctx.userId,
            id,
            undefined,
            {
              ...(duplicateReason ? { duplicateReason } : {}),
              ...(voucherSeries ? { voucherSeries } : {}),
            },
          )
          return NextResponse.json({ data: { entry } })
        } catch (err) {
          if (err instanceof SkattekontoBookingError) {
            const status =
              err.code === 'TRANSACTION_NOT_FOUND' ? 404
              : err.code === 'ALREADY_BOOKED' ? 409
              : err.code === 'ROW_IGNORED' ? 409
              : err.code === 'LEDGER_TWIN_EXISTS' ? 409
              : err.code === 'LEDGER_COVER_EXISTS' ? 409
              : err.code === 'LEDGER_DIRECT_EXISTS' ? 409
              : err.code === 'PERIOD_LOCKED' ? 423
              : err.code === 'NO_COUNTER_ACCOUNT' ? 422
              : err.code === 'SKATTEKONTO_LEDGER_READ_FAILED' ? 503
              : err.code === 'CLAIM_FAILED' ? 503
              : err.code === 'ROT_RUT_REQUEST_NOT_FOUND' ? 409
              : err.code === 'ROT_RUT_REQUEST_CANCELLED_OR_REJECTED' ? 409
              : 400
            return NextResponse.json(
              {
                error: err.message,
                code: err.code,
                ...(err.ledgerTwins ? { ledger_twins: err.ledgerTwins } : {}),
                ...(err.ledgerCover ? { ledger_cover: err.ledgerCover } : {}),
                ...(err.ledgerDirect ? { ledger_direct: err.ledgerDirect } : {}),
              },
              { status },
            )
          }
          return handleSkvError(err)
        }
      },
    },

    // ── Matcha mot befintligt verifikat ──────────────────────────────
    // List candidate journal entries already touching 1630 with the right
    // amount/side near the transaction date. Lets the user link the SKV
    // row to a manually-booked bank transfer instead of creating a duplicate
    // verifikat. Returns at most 25 candidates.
    {
      method: 'GET',
      path: '/skattekonto/transaktioner/:id/match-candidates',
      handler: async (request: Request, ctx: ExtensionContext) => {
        const url = new URL(request.url)
        const id = url.searchParams.get('_id')
        if (!id) {
          return NextResponse.json({ error: 'Saknar transaktions-id' }, { status: 400 })
        }
        try {
          const { candidates } = await findMatchCandidates(ctx.supabase, ctx.companyId, id)
          const ledgerCover = candidates.length === 0 ? await coverForRows(ctx.supabase, ctx.companyId, [id]) : null
          return NextResponse.json({ data: { candidates, ...(ledgerCover ? { ledger_cover: ledgerCover } : {}) } })
        } catch (err) {
          if (err instanceof SkattekontoMatchError) {
            const status =
              err.code === 'TRANSACTION_NOT_FOUND' ? 404
              : err.code === 'ALREADY_BOOKED' ? 409
              : 400
            return NextResponse.json({ error: err.message, code: err.code }, { status })
          }
          return handleSkvError(err)
        }
      },
    },

    // ── Matcha flera händelser mot ett verifikat ─────────────────────
    // The bulk bar's "Matcha mot verifikat": candidates for several open
    // rows the user ticked together (findGroupMatchCandidates). The rows may
    // have either sign and different dates. Linking reuses POST /:id/match
    // with also_transaction_ids, which checks the whole group again.
    {
      method: 'POST',
      path: '/skattekonto/transaktioner/group-match-candidates',
      // Lists match candidates from reads only; linking is POST /:id/match.
      viewerMay: true,
      handler: async (request: Request, ctx: ExtensionContext) => {
        let body: unknown
        try {
          body = await request.json()
        } catch {
          // A body that is not JSON is answered as a 400.
          return NextResponse.json({ error: 'Ogiltig JSON i förfrågan.' }, { status: 400 })
        }
        const parsed = SkattekontoGroupMatchSchema.safeParse(body)
        if (!parsed.success) {
          return NextResponse.json(
            { error: 'Ogiltiga parametrar: transaction_ids måste vara en lista med 2-50 transaktions-id.' },
            { status: 400 },
          )
        }
        try {
          const { candidates } = await findGroupMatchCandidates(
            ctx.supabase,
            ctx.companyId,
            parsed.data.transaction_ids,
          )
          const ledgerCover =
            candidates.length === 0
              ? await coverForRows(ctx.supabase, ctx.companyId, parsed.data.transaction_ids)
              : null
          return NextResponse.json({ data: { candidates, ...(ledgerCover ? { ledger_cover: ledgerCover } : {}) } })
        } catch (err) {
          if (err instanceof SkattekontoMatchError) {
            const status =
              err.code === 'TRANSACTION_NOT_FOUND' ? 404
              : err.code === 'ALREADY_BOOKED' ? 409
              : err.code === 'ROW_IGNORED' ? 409
              : 422
            return NextResponse.json({ error: err.message, code: err.code }, { status })
          }
          return handleSkvError(err)
        }
      },
    },

    // Link the SKV row to a chosen candidate. No new verifikat is created:
    // we just write journal_entry_id onto skattekonto_transactions. The
    // candidate is re-validated server-side (matching 1630 line, not already
    // linked) to catch races and a malicious client.
    {
      method: 'POST',
      path: '/skattekonto/transaktioner/:id/match',
      handler: async (request: Request, ctx: ExtensionContext) => {
        const url = new URL(request.url)
        const id = url.searchParams.get('_id')
        if (!id) {
          return NextResponse.json({ error: 'Saknar transaktions-id' }, { status: 400 })
        }
        let body: { journal_entry_id?: string; also_transaction_ids?: unknown }
        try {
          body = (await request.json()) as { journal_entry_id?: string; also_transaction_ids?: unknown }
        } catch {
          // A body that is not JSON is answered as a 400.
          return NextResponse.json({ error: 'Ogiltig request body' }, { status: 400 })
        }
        if (!body.journal_entry_id || typeof body.journal_entry_id !== 'string') {
          return NextResponse.json(
            { error: 'Saknar journal_entry_id' },
            { status: 400 },
          )
        }
        // A combined candidate (crm#128) names the other rows that settle the
        // verifikat together with this one; they are linked all or nothing.
        const also = body.also_transaction_ids
        if (
          also !== undefined &&
          (!Array.isArray(also) ||
            also.length > 49 ||
            !also.every((v): v is string => typeof v === 'string' && v.length > 0))
        ) {
          return NextResponse.json(
            { error: 'also_transaction_ids måste vara en lista med högst 49 transaktions-id.' },
            { status: 400 },
          )
        }
        try {
          await matchSkattekontoToEntry(
            ctx.supabase,
            ctx.companyId,
            id,
            body.journal_entry_id,
            (also as string[] | undefined) ?? [],
          )
          return NextResponse.json({ data: { ok: true } })
        } catch (err) {
          if (err instanceof SkattekontoMatchError) {
            const status =
              err.code === 'TRANSACTION_NOT_FOUND' ? 404
              : err.code === 'ENTRY_NOT_FOUND' ? 404
              : err.code === 'ALREADY_BOOKED' ? 409
              : err.code === 'ROW_IGNORED' ? 409
              : err.code === 'ENTRY_ALREADY_LINKED' ? 409
              : 422
            return NextResponse.json({ error: err.message, code: err.code }, { status })
          }
          return handleSkvError(err)
        }
      },
    },

    // ── Ignorera / återställ en rad ───────────────────────────────────
    // Skattekonto rows mirror Skatteverket's ledger and are never deleted;
    // is_ignored is the sanctioned way to take an unbookable row off the
    // work list (e.g. an EF row predating the first räkenskapsår). Fully
    // reversible: PATCH { is_ignored: false } restores it. A booked row
    // cannot be ignored (409; the DB CHECK enforces the same invariant).
    {
      method: 'PATCH',
      path: '/skattekonto/transaktioner/:id/ignore',
      handler: async (request: Request, ctx: ExtensionContext) => {
        const url = new URL(request.url)
        const id = url.searchParams.get('_id')
        if (!id) {
          return NextResponse.json({ error: 'Saknar transaktions-id' }, { status: 400 })
        }
        let body: { is_ignored?: unknown }
        try {
          body = (await request.json()) as { is_ignored?: unknown }
        } catch {
          // A body that is not JSON is answered as a 400.
          return NextResponse.json({ error: 'Ogiltig request body' }, { status: 400 })
        }
        if (typeof body.is_ignored !== 'boolean') {
          return NextResponse.json(
            { error: 'is_ignored måste vara true eller false' },
            { status: 400 },
          )
        }
        const isIgnored = body.is_ignored

        // The same service as the reconciliation page's ignore (core
        // lib/skatteverket/skattekonto-link.ts): one rule for which rows may
        // be ignored, and ignoring drops a standing proposal.
        try {
          await setSkattekontoRowIgnored(ctx.supabase, ctx.companyId, id, isIgnored)
        } catch (err) {
          if (!(err instanceof SkattekontoLinkError)) return handleSkvError(err)
          const status = err.code === 'TRANSACTION_NOT_FOUND' ? 404 : err.code === 'ALREADY_BOOKED' ? 409 : 500
          return NextResponse.json({ error: err.message }, { status })
        }

        return NextResponse.json({ data: { ok: true, is_ignored: isIgnored } })
      },
    },
  ],

  // No email consumers. skattekonto.connection.expired is still emitted
  // (needs_reconsent flagging, UI banner, agent briefing) but a per-episode
  // expiry mail is one mail per connect with SKV's 65-minute sessions, which
  // trains users to ignore it (DECISIONS.md 2026-08-25). The skattekonto
  // drift mail was removed 2026-09-02: the reconciliation page and the Hem
  // notice (lib/notices/categories.ts detectSkvUnexplained) are the surface,
  // and the mail alerted on raw saldo-vs-1630 gaps that unbooked rows explain.
  eventHandlers: [],

  // Registry-resolved commit services for the MCP submit tools. The core
  // pending-operations dispatcher (lib/pending-operations/commit.ts) cannot
  // import this extension (CI guard), so it reaches these through
  // extensionRegistry.get('skatteverket')?.services when committing a staged
  // submit_vat_declaration / submit_agi operation. Commit = "send for BankID
  // signing" (returns a signing link), never "file".
  services: {
    commitSubmitVatDeclaration,
    commitSubmitAgi,
    // Commit side of the staged book_skattekonto_row(s) MCP ops: books
    // already-synced skattekonto rows through the bookkeeping engine.
    commitBookSkattekontoRows,
    // Read service for the v1 REST endpoint (issue #1663): filed
    // momsdeklarationer (inlamnat) and beslut (beslutat). Contract in
    // lib/skatteverket/declaration-status.ts.
    fetchVatDeclarationStatus,
    // AGI pre-validation and the manual skattekonto sync for the v1
    // operations (lib/operations/skatteverket.ts). Contract in
    // lib/skatteverket/extension-actions.ts; the routes above call the same
    // functions.
    validateAgiUppgift,
    syncSkattekontoNow,
    previewSkattekontoSync,
    // The ombud state core's pages ask for is in ./page-services.ts.
    // The deep link and the check for the client connect link, which has no
    // session (lib/skatteverket/ombud-link.ts).
    ombudLinkForCompany,
    checkOmbudForCompany,
  },
}

// ── Helpers ───────────────────────────────────────────────────────────

/**
 * Parse and validate declaration request body, then compute the momsuppgift.
 *
 * The computation itself lives in lib/declaration-prep.ts (buildMomsuppgift)
 * so the commit-side service and MCP tools file exactly the same numbers this
 * route does: see the no-drift note there. This shell only parses the body.
 */
async function parseDeclarationRequest(
  request: Request,
  ctx: ExtensionContext
): Promise<VatDeclarationPrep> {
  return buildMomsuppgift(ctx.supabase, ctx.companyId, await parseDeclarationInput(request))
}

/** The period a declaration request names, checked for the required fields. */
async function parseDeclarationInput(
  request: Request,
): Promise<{ periodType: VatPeriodType; year: number; period: number; fiscalPeriodId?: string }> {
  const body = await request.json()
  const { periodType, year, period, fiscalPeriodId } = body as {
    periodType: VatPeriodType
    year: number
    period: number
    fiscalPeriodId?: string
  }

  if (!periodType || !year || !period) {
    throw new Error('Saknar obligatoriska fält: periodType, year, period')
  }

  return { periodType, year, period, fiscalPeriodId }
}

/** A Skatteverket request named a redovisare that is not the active company's own. */
class RedovisareNotCompanyError extends Error {
  readonly code = 'SKV_REDOVISARE_NOT_COMPANY'
}

/**
 * Parse redovisare and redovisningsperiod from query params.
 * Used by GET/PUT/DELETE endpoints that don't need a full body.
 *
 * The redovisare answered is always the company's own (resolveRedovisare),
 * never the URL's: a read may run on Accounted's own certificate
 * (resolveReadAuth with a moms_ombud grant), which Skatteverket answers for
 * every company that appointed Accounted, so a number taken from the URL
 * would read another customer's filings. A URL naming another number is
 * refused rather than silently corrected: the page that sent it is stale.
 */
async function parseQueryParams(
  request: Request,
  ctx: ExtensionContext
): Promise<{ redovisare: string; redovisningsperiod: string }> {
  const url = new URL(request.url)
  const named = url.searchParams.get('redovisare')
  const redovisningsperiod = url.searchParams.get('redovisningsperiod')

  if (!named || !redovisningsperiod) {
    throw new Error('Saknar obligatoriska parametrar: redovisare, redovisningsperiod')
  }

  const redovisare = await resolveRedovisare(ctx.supabase, ctx.companyId)
  if (!sameOrgNumber(named, redovisare)) throw new RedovisareNotCompanyError()

  return { redovisare, redovisningsperiod }
}

/** The period named by the request's optional periodType/year/period query params; null without them. */
function vatPeriodFromRequest(request: Request): { periodType: VatPeriodType; year: number; period: number } | null {
  const url = new URL(request.url)
  const periodType = url.searchParams.get('periodType') as VatPeriodType | null
  const year = Number(url.searchParams.get('year'))
  const period = Number(url.searchParams.get('period'))
  if (
    (periodType !== 'monthly' && periodType !== 'quarterly' && periodType !== 'yearly') ||
    !Number.isFinite(year) ||
    !Number.isFinite(period) ||
    !year ||
    !period
  ) {
    return null
  }
  return { periodType, year, period }
}

/**
 * Complete the moms deadline for the period the request names
 * (vatPeriodFromRequest). Every moms deadline type is
 * passed: the cadences' tax_period formats never overlap, so the label alone
 * picks the row. Best-effort by design (completeTaxDeadline never throws).
 */
async function completeVatDeadlineFromRequest(
  request: Request,
  ctx: ExtensionContext,
  newStatus: 'submitted' | 'confirmed'
): Promise<void> {
  const named = vatPeriodFromRequest(request)
  if (!named) return
  await completeTaxDeadline(
    ctx.supabase,
    ctx.companyId,
    [...VAT_FILING_DEADLINE_TYPES],
    await vatPeriodTaxLabel(ctx.supabase, ctx.companyId, named),
    newStatus
  )
}

/** The AGI routes' `{ salaryRunId }` body, or null when it names none. */
async function readSalaryRunId(request: Request): Promise<string | null> {
  const body = (await request.json().catch(() => ({}))) as { salaryRunId?: unknown }
  return typeof body.salaryRunId === 'string' && body.salaryRunId ? body.salaryRunId : null
}

/**
 * A chain step's refusal, as the AGI panel routes answer it: one shape for
 * the one-click chain and both advanced steps. Still processing is no
 * success, so never a 2xx: the panel shows the sentence and the user tries
 * again.
 */
function agiStepFailureResponse(failure: AgiStepFailure): NextResponse {
  return NextResponse.json(
    {
      error: failure.error,
      code: failure.code,
      ...(failure.details ? { details: failure.details } : {}),
    },
    { status: failure.httpStatus === 202 ? 409 : failure.httpStatus },
  )
}

/**
 * Convert Skatteverket errors to appropriate HTTP responses.
 */
/**
 * A shared-service failure (lib/core-actions.ts) in the envelope these
 * dashboard routes always answered: the paywall 403, the SKV auth codes the
 * reconnect UI reads (via handleSkvError), and Skatteverket's own status and
 * felkod for a refused kontrollera call.
 */
function skvActionFailureResponse(failure: SkvActionFailure): NextResponse {
  if (failure.code === 'SKATTEVERKET_CAPABILITY_BLOCKED') return capabilityBlockedResponse(CAPABILITY.skatteverket)
  const details = failure.details ?? {}
  const skvCode = details.skv_code as SkatteverketAuthError['code'] | undefined
  if (skvCode) return handleSkvError(new SkatteverketAuthError(failure.error, skvCode))
  const status = typeof details.skv_status === 'number' ? details.skv_status : failure.http_status
  return NextResponse.json(
    { error: failure.error, code: details.skv_kod ?? failure.code },
    { status },
  )
}

/**
 * A gateway or unavailable answer: the service is down, not refusing this
 * request. A 500 is left out: one that comes back every time is not cured by
 * waiting.
 */
const SERVICE_DOWN_STATUSES = new Set([502, 503, 504])

/**
 * Ombudshantering itself unreachable: a 502/503/504 from it, no answer within
 * the data call's timeout, or no connection at all.
 */
function ombudServiceDown(err: unknown): boolean {
  if (err instanceof OmbudApiError) {
    return err.code === 'OBR_HTTP_ERROR' && err.status !== undefined && SERVICE_DOWN_STATUSES.has(err.status)
  }
  return skvUnreachable(err)
}

/**
 * A refused Momsdeklaration call as the route's answer: Skatteverket's status,
 * what it said as a sentence, and the same answer in fields (lib/vat-refusal.ts).
 */
async function vatRefusalResponse(response: Response, step: VatRefusalStep): Promise<NextResponse> {
  const refusal: VatRefusal = await readVatRefusal(response, step)
  return NextResponse.json({ error: refusal.message, skv: refusal.details }, { status: refusal.status })
}

/**
 * A momsdeklaration whose read of the books waits for an unfinished SIE
 * import (withSIEPeriodRead answers SIE_IMPORT_UNFINISHED), refused before
 * anything went to Skatteverket: the registry's entry, whose sentence says to
 * wait, or resume or undo the import, and try again. Null for any other
 * failure.
 */
function sieImportHold(err: unknown): StructuredErrorEntry | null {
  return (err as { code?: unknown } | null)?.code === 'SIE_IMPORT_UNFINISHED'
    ? (getErrorEntry('SIE_IMPORT_UNFINISHED') ?? null)
    : null
}

/**
 * A typed error of the bookkeeping engine, which reaches handleSkvError today
 * when a skattekonto row is booked (an account that is not active in the
 * chart, a verifikat that does not balance, a required dimension): the books'
 * own answer, not a failure of the contact with Skatteverket. Its code, the
 * status the registry gives the code, its Swedish sentence (the registry's
 * when the mapped one does not read as written for a person) and its
 * details, in the { error, code } shape the panels read. It used to fall to
 * handleSkvError's last resort: a 500 without a code, logged as an API error.
 * Null for anything else, and for a code the registry does not hold.
 */
function bookkeepingRefusalResponse(err: unknown): NextResponse | null {
  if (!isBookkeepingError(err)) return null
  const { code, details } = extractBookkeepingDetails(err)
  const entry = getErrorEntry(code)
  if (!entry) return null
  // A refusal is an expected answer; only the engine's own failure (a 500 in
  // the registry) is an error.
  if (entry.httpStatus >= 500) log.error(code, toError(err))
  else log.warn(code, toError(err))
  return NextResponse.json(
    { error: userFacingFailure(err, entry.message_sv), code, ...(details ? { details } : {}) },
    { status: entry.httpStatus },
  )
}

function handleSkvError(err: unknown): NextResponse {
  if (err instanceof SkatteverketAuthError) {
    // MISSING_SCOPE returns 401: the existing token works, but it doesn't
    // grant access to this resource. Treating it as 401 (rather than 403)
    // signals to the frontend that the right remediation is to reconnect,
    // not to ask the user to gain new authorization at SKV.
    const status = err.code === 'NOT_CONNECTED' ? 401
      : err.code === 'BEHORIGHET_SAKNAS' ? 403
      : err.code === 'SESSION_EXPIRED' || err.code === 'REFRESH_EXHAUSTED' ? 401
      : err.code === 'MISSING_SCOPE' ? 401
      : err.code === 'TOKEN_CORRUPTED' ? 401
      : err.code === 'TOKEN_REVOKED' ? 401
      : 403

    return NextResponse.json(
      // Connecting again is the way out of a token without the API's scope,
      // whose code says only that access was refused.
      { error: err.message, code: err.code, ...(err.detail === 'SCOPE_NOT_GRANTED' ? { connect: true } : {}) },
      { status }
    )
  }

  if (err instanceof FilingIdentityError) {
    return NextResponse.json({ error: err.message, code: err.code }, { status: 422 })
  }

  // The company has no organisationsnummer (resolveRedovisare): a refusal the
  // person resolves in the settings, in the { error, code } shape the panels read.
  if ((err as { code?: unknown } | null)?.code === 'SKV_ORG_NUMBER_MISSING') {
    const entry = getErrorEntry('SKV_ORG_NUMBER_MISSING')!
    return NextResponse.json({ error: entry.message_sv, code: 'SKV_ORG_NUMBER_MISSING' }, { status: entry.httpStatus })
  }

  if (err instanceof RedovisareNotCompanyError) {
    return errorResponseFromCode(err.code, log)
  }

  // The company keeps its skattekonto outside the books
  // (lib/company/skattekonto-in-books.ts): a refusal, in the
  // { error, code } shape the panels read.
  if (isSkattekontoNotInBooksRefusal(err)) {
    const entry = getErrorEntry('SKATTEKONTO_NOT_IN_BOOKS')
    return NextResponse.json(
      { error: entry?.message_sv ?? (err as Error).message, code: 'SKATTEKONTO_NOT_IN_BOOKS' },
      { status: entry?.httpStatus ?? 409 },
    )
  }

  // An SIE import of the company is unfinished (sieImportHold): a refusal,
  // in the same shape.
  const held = sieImportHold(err)
  if (held) {
    return NextResponse.json({ error: held.message_sv, code: 'SIE_IMPORT_UNFINISHED' }, { status: held.httpStatus })
  }

  // Skatteverket gave no answer: its side, not a fault of ours, so a warning
  // with the registry's code and status (skvUnavailableAnswer), in the
  // { error, code } shape the panels read from every branch here.
  if (skvUnreachable(err)) {
    log.warn('skatteverket did not answer', { cause: err.cause instanceof Error ? err.cause.message : String(err.cause) })
    const answer = skvUnavailableAnswer()
    return NextResponse.json({ error: answer.messageSv, code: answer.code }, { status: answer.httpStatus })
  }

  const refused = bookkeepingRefusalResponse(err)
  if (refused) return refused

  log.error('API error', err)
  return NextResponse.json(
    { error: skvUnexpectedFailureMessage(err) },
    { status: 500 }
  )
}

// ── MCP submit commit services ─────────────────────────────────────────
//
// Registry-resolved by lib/pending-operations/commit.ts when a staged
// submit_vat_declaration / submit_agi op is approved. "Commit" runs the SKV
// chain up to the BankID signing link and returns it: the user's signature in
// the browser is the irreversible filing act, outside this code.
//
// Direct lib calls bypass the HTTP dispatcher's SKATTEVERKET_ENABLED gate
// (app/api/extensions/ext/[...path]/route.ts), so each service checks the flag
// itself and returns a recoverable EXTENSION_DISABLED result (the op stays
// reviewable). SkatteverketAuthError (no connection / scope / quota) is
// likewise recoverable, and so is Skatteverket's service being down (its
// 502/503/504, or no answer at all), for a momsdeklaration and an AGI alike.
// SKV business rejections are non-recoverable → the op is consumed and the
// user regenerates + re-stages.

const EXTENSION_DISABLED_RESULT: Extract<SkvSubmitResult, { ok: false }> = {
  ok: false,
  code: 'EXTENSION_DISABLED',
  http_status: 503,
  recoverable: true,
  error: 'Kopplingen till Skatteverket är inte aktiverad i den här installationen.',
}

/**
 * Commit service for the staged book_skattekonto_row / book_skattekonto_rows
 * MCP operations. Registry-resolved by lib/pending-operations/commit.ts on
 * approval. Books already-synced skattekonto_transactions rows as posted
 * verifikat through the SAME batch helper the HTTP bokfor-batch route uses
 * (draft + commit per row via the bookkeeping engine, requireSettled): no
 * SKV API call is involved. Row failures come back as per-row data, never as
 * a thrown error, so a partial batch commits with the failures listed.
 *
 * Gated on SKATTEVERKET_ENABLED for parity with the HTTP surface: the
 * dispatcher blocks the whole extension route family behind that flag, so a
 * direct lib call must not book where the web app could not. Recoverable:
 * the op stays reviewable and a re-approve works once the env is enabled.
 */
async function commitBookSkattekontoRows(
  supabase: SupabaseClient,
  userId: string,
  companyId: string,
  params: Record<string, unknown>,
): Promise<SkattekontoBookCommitResult> {
  if (!isSkatteverketEnabled()) return EXTENSION_DISABLED_RESULT

  const raw = params.ids
  const ids = Array.isArray(raw)
    ? [...new Set(raw.filter((v): v is string => typeof v === 'string' && v.length > 0))]
    : []
  if (ids.length === 0 || ids.length > 200) {
    return {
      ok: false,
      code: 'INVALID_PARAMS',
      http_status: 400,
      recoverable: false,
      error: 'ids måste vara en lista med 1-200 transaktions-id.',
    }
  }

  // Rows the reviewer approved booking although the ledger already holds a
  // verifikat for the event (staged with allow_duplicate / allow_duplicate_ids
  // and the duplicate_reason the verifikat notes carry). An op staged without
  // a reason keeps the guard on for every row.
  const rawAllow = params.allow_duplicate_ids
  const allowDuplicateIds = Array.isArray(rawAllow)
    ? rawAllow.filter((v): v is string => typeof v === 'string' && ids.includes(v))
    : []
  const duplicateReason = normaliseDuplicateReason(params.duplicate_reason)
  const voucherSeries = typeof params.voucher_series === 'string' && /^[A-Z]$/.test(params.voucher_series)
    ? params.voucher_series
    : undefined

  try {
    const result = await bokforSkattekontoTransactionsBatch(supabase, companyId, userId, ids, {
      ...(voucherSeries ? { voucherSeries } : {}),
      allowDuplicateIds,
      ...(duplicateReason ? { duplicateReason } : {}),
    })
    return { ok: true, ...result }
  } catch (err) {
    // The company chose to keep its skattekonto outside the books after the
    // op was staged: a refusal, not a failure.
    if (isSkattekontoNotInBooksRefusal(err)) {
      const entry = getErrorEntry('SKATTEKONTO_NOT_IN_BOOKS')
      return {
        ok: false,
        code: 'SKATTEKONTO_NOT_IN_BOOKS',
        http_status: entry?.httpStatus ?? 409,
        recoverable: false,
        error: entry?.message_sv ?? (err as Error).message,
      }
    }
    // A read that failed for a moment (a statement timeout, a dropped
    // connection) before the first row: nothing was booked, so the operation
    // is kept and approved again instead of used up.
    if (
      failedBeforeAnyBooking(err) &&
      (isOutage(err) || isTransientFailure(err, err instanceof Error ? err.message : String(err)))
    ) {
      const transient = getErrorEntry('TRANSIENT_ERROR')!
      log.warn('a transient read stopped the skattekonto booking before any row; the operation stays pending', {
        companyId,
        rowCount: ids.length,
        error: err instanceof Error ? err.message : String(err),
      })
      return { ok: false, code: 'TRANSIENT_ERROR', http_status: transient.httpStatus, recoverable: true, error: transient.message_sv }
    }
    // bokforSkattekontoTransactionsBatch catches per-row errors itself; a
    // throw here is a batch-level failure (e.g. rule-context load): internal,
    // non-recoverable, the user re-stages after the underlying issue is fixed.
    log.error('commitBookSkattekontoRows failed', {
      companyId,
      rowCount: ids.length,
      error: err instanceof Error ? err.message : String(err),
    })
    // Fixed public message: the raw exception stays in the server log above
    // and must not flow back to API callers (it can carry DB/row details).
    return {
      ok: false,
      code: 'SKATTEKONTO_BOOKING_FAILED',
      http_status: 500,
      recoverable: false,
      error: 'Skattekonto-raderna kunde inte bokföras. Försök igen eller kontakta supporten.',
    }
  }
}

/**
 * An approval that met no answer from Skatteverket, or Skatteverket's own
 * 502, 503 or 504: the registry's code, status and retryable flag
 * (skvUnavailableAnswer), so the operation stays pending and the same
 * approval can be given again. `error` keeps the sentence a door words for
 * Skatteverket's own answer; without one the person reads the registry's.
 */
function skvUnavailableSubmitResult(
  error?: string,
  details?: Record<string, unknown>,
): Extract<SkvSubmitResult, { ok: false }> {
  const answer = skvUnavailableAnswer()
  return {
    ok: false,
    code: answer.code,
    http_status: answer.httpStatus,
    recoverable: answer.retryable,
    error: error ?? answer.messageSv,
    ...(details ? { details } : {}),
  }
}

/**
 * Translate a thrown error inside a submit commit service to a SkvSubmitResult.
 *
 * Recoverable, so the op stays reviewable and the same approval can be given
 * again:
 *   - SkatteverketAuthError (connection / scope / quota): the user reconnects;
 *   - no answer from Skatteverket at all (the transport's time limit, or no
 *     connection): as little a verdict on the declaration as its own 503.
 *     Approving again runs the calls a re-staged operation would run, and
 *     nothing is filed before the BankID signature, so consuming the
 *     operation would prevent no call, only add the re-staging.
 * Anything else is a non-recoverable internal error → the op is rejected.
 *
 * Writes no audit row: a failed outbound call was already recorded by the
 * transport under its own label, and a failure before any call made none.
 */
function mapServiceError(
  err: unknown,
  companyId: string,
  declaration: 'momsdeklaration' | 'AGI',
): Extract<SkvSubmitResult, { ok: false }> {
  if (err instanceof SkatteverketAuthError) {
    const mapped = skvAuthCodeToStructured(err.code)
    return { ok: false, code: mapped.code, http_status: mapped.httpStatus, recoverable: true, error: err.message }
  }
  if (skvUnreachable(err)) {
    log.warn(`skatteverket did not answer the ${declaration} submit`, {
      companyId,
      cause: err.cause instanceof Error ? err.cause.message : String(err.cause),
    })
    return skvUnavailableSubmitResult()
  }
  // An SIE import of the company is unfinished (sieImportHold): nothing was
  // sent, so the operation is kept and approved again once the import is
  // completed or undone.
  const held = sieImportHold(err)
  if (held) {
    return { ok: false, code: 'SIE_IMPORT_UNFINISHED', http_status: held.httpStatus, recoverable: true, error: held.message_sv }
  }
  // A read of our own database that failed for a moment (a statement
  // timeout, a dropped connection): nothing is filed before the BankID
  // signature, as for Skatteverket's own 503 above, so the operation is kept
  // and approved again instead of consumed.
  if (isTransientFailure(err, err instanceof Error ? err.message : String(err))) {
    const transient = getErrorEntry('TRANSIENT_ERROR')!
    log.warn(`a transient failure stopped the ${declaration} submit`, {
      companyId,
      error: err instanceof Error ? err.message : String(err),
    })
    return { ok: false, code: 'TRANSIENT_ERROR', http_status: transient.httpStatus, recoverable: true, error: transient.message_sv }
  }
  // The thrown text is for the log, and this is its only record: the approver
  // (a person in the app, or an agent) reads a sentence.
  log.error('commit service failed', err)
  return {
    ok: false,
    code: 'SKATTEVERKET_INTERNAL_ERROR',
    http_status: 500,
    recoverable: false,
    error: skvUnexpectedFailureMessage(err),
  }
}

/**
 * VAT "skicka för signering": POST /utkast + PUT /las → signeringslänk.
 * Recompute-at-commit (buildMomsuppgift over posted entries) so the figures
 * filed equal what the preview showed for the same ledger state.
 */
async function commitSubmitVatDeclaration(
  supabase: SupabaseClient,
  userId: string,
  companyId: string,
  params: Record<string, unknown>,
): Promise<SkvSubmitResult> {
  if (!isSkatteverketEnabled()) return EXTENSION_DISABLED_RESULT

  const periodType = params.period_type as VatPeriodType
  const year = params.year as number
  const period = params.period as number
  const fiscalPeriodId = params.fiscal_period_id as string | undefined
  const ctx = createExtensionContext(supabase, userId, companyId, 'skatteverket')

  try {
    // The staged figures were already reviewed at approval time, so the
    // chain starts at the utkast write (no kontrollera pre-step here). The
    // chain still runs the completeness verdict on the books as they are
    // now: an op staged before they changed is refused, not filed.
    const result = await submitVatDeclarationChain(ctx, { periodType, year, period, fiscalPeriodId })
    if (!result.ok && result.stage === 'completeness') {
      // Non-recoverable by design: the op's reviewed figures no longer pass,
      // so it is consumed; the user fixes the findings and stages anew.
      return {
        ok: false, code: 'VAT_DECLARATION_INCOMPLETE', http_status: result.httpStatus,
        recoverable: false, error: result.error,
        details: { completeness_checks: result.completenessChecks ?? [] },
      }
    }
    if (!result.ok) {
      // Skatteverket's own answer rides along in fields (status, kod, its
      // messages, the boxes it names), so the approver and the stored
      // operation say why, not only that it was refused (crm#1866).
      // A declaration locked without a signing link (locked_without_link)
      // carries no answer of Skatteverket's, so it is consumed below: an
      // approval given again would meet the lock.
      const details = {
        stage: result.stage,
        draft_saved: result.draftSaved,
        ...(result.lockedWithoutLink ? { locked_without_link: true } : {}),
        ...(result.skv ?? {}),
        ...(result.kontrollresultat ? { kontrollresultat: result.kontrollresultat } : {}),
      }
      // Skatteverket's service down (its own 502, 503 or 504), which says
      // nothing about the declaration: the operation waits and the same
      // approval can be given again. Every other refusal consumes it.
      if (result.skv && SERVICE_DOWN_STATUSES.has(result.skv.skv_status)) {
        return skvUnavailableSubmitResult(result.error, details)
      }
      return {
        ok: false, code: 'SKATTEVERKET_SUBMIT_REJECTED', http_status: result.httpStatus,
        recoverable: false, error: result.error, details,
      }
    }
    return {
      ok: true,
      signing_url: result.signingUrl,
      redovisningsperiod: result.redovisningsperiod,
      redovisare: result.redovisare,
      kontrollresultat: result.kontrollresultat,
    }
  } catch (err) {
    return mapServiceError(err, companyId, 'momsdeklaration')
  }
}

/** What an approval says when the AGI underlag was regenerated before the POST. */
const AGI_UNDERLAG_REGENERATED_NOTE =
  'The AGI underlag was regenerated from current data before it was posted, so it differs from the one last generated or downloaded. Ask the user to review it in Mina sidor before signing.'

/**
 * AGI "skicka för signering" for an approved MCP operation: submitAgiChain
 * (lib/agi-submit.ts), the chain the panel's one-click route runs, in the
 * pending-operation result shape (underlag_regenerated and a note when the
 * stored XML was replaced).
 */
async function commitSubmitAgi(
  supabase: SupabaseClient,
  userId: string,
  companyId: string,
  params: Record<string, unknown>,
): Promise<SkvSubmitResult> {
  if (!isSkatteverketEnabled()) return EXTENSION_DISABLED_RESULT

  const salaryRunId = params.salary_run_id as string
  const ctx = createExtensionContext(supabase, userId, companyId, 'skatteverket')

  try {
    // The chain the AGI panel's one-click route runs too (lib/agi-submit.ts).
    const result = await submitAgiChain(supabase, userId, companyId, ctx.settings, salaryRunId)
    if (!result.ok) {
      // Skatteverket's service down (its own 502, 503 or 504 on a refused
      // call, whose status the step carries) says nothing about the AGI: the
      // operation waits, as an approved momsdeklaration does. What a gateway
      // answers then is its own page or JSON, so the approver reads our
      // sentence and the answer goes to the log. Every other refusal keeps
      // the step's own verdict and words.
      if (result.code === 'SKATTEVERKET_SUBMIT_REJECTED' && SERVICE_DOWN_STATUSES.has(result.httpStatus)) {
        log.warn("skatteverket's service was down for the AGI submit", {
          companyId,
          status: result.httpStatus,
          answer: result.error,
        })
        return skvUnavailableSubmitResult(SKV_SERVICE_FAILING_SV)
      }
      return {
        ok: false,
        code: result.code,
        http_status: result.httpStatus,
        recoverable: result.recoverable,
        error: result.error,
        ...(result.details ? { details: result.details } : {}),
      }
    }
    return {
      ok: true,
      signing_url: result.signingUrl,
      arbetsgivare: result.arbetsgivare,
      period: result.period,
      inlamning_id: result.inlamningId,
      tillstand: result.tillstand,
      // The stored XML was replaced before the POST: the approver is told
      // the figures posted differ from the underlag last generated.
      ...(result.underlagRegenerated ? { underlag_regenerated: true, note: AGI_UNDERLAG_REGENERATED_NOTE } : {}),
    }
  } catch (err) {
    return mapServiceError(err, companyId, 'AGI')
  }
}
