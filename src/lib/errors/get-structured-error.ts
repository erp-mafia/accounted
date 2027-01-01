/**
 * Structured error shape designed for agents (MCP, automation) that need to
 * dispatch on error programmatically rather than read the Swedish prose.
 *
 * Key design decisions:
 *   - code is machine-readable and stable; agents pattern-match on it
 *   - message_sv is the existing UI string from getErrorMessage()
 *   - message_en gives the agent a translation it can act on without parsing
 *     Swedish tokens
 *   - remediation, when present, points the agent at a tool/args/resource
 *     that fixes the problem. Optional: only set when there's a clear
 *     mechanical next step
 *
 * Both MCP and REST consume this. errorResponse() below produces the standard
 * REST envelope so a single registry covers every entry point.
 */
import { NextResponse } from 'next/server'
import { userFacingCode } from './user-facing'
import { toError } from './to-error'
import { ZodError } from 'zod'
import { getErrorMessage } from './get-error-message'
import { databaseRefusal } from './database-refusal'
import { foreignKeyRefusal } from './foreign-key-refusal'
import { fieldValidationError, zodErrorFieldIssues } from './refusal'
import {
  conflictCode,
  getErrorEntry,
  siCreateInvalidInputMessages,
  type StructuredErrorEntry,
  type StructuredErrorRemediation,
} from './structured-errors'
import { matchSiAfterStornoMessages } from './match-si-after-storno'
import { bankRowAlreadyBookedMessages } from './match-si-tx-already-booked'
import { PROPOSALS_PLACE } from '@/lib/pending-operations/proposals-place'
import { agiIncompleteDataMessages } from '@/lib/salary/agi/missing-company-data'
import { peppolRefusalMessages } from '@/lib/invoices/peppol-refusal-code'
import {
  AccountsNotInChartError,
  AccruedCostPeriodInvalidError,
  AccruedCostPeriodLockedError,
  AccruedIncomePeriodInvalidError,
  AccruedIncomePeriodLockedError,
  DeferralPeriodPastError,
  deferralPeriodPastDetails,
  monthlyRevaluationHalfStandsDetails,
  monthlyRevaluationStornoRefusedDetails,
  BookkeepingDatabaseError,
  CannotCancelNonDraftError,
  CannotEditNonDraftError,
  CannotCorrectNonPostedError,
  CannotReverseNonPostedError,
  CannotReverseStornoError,
  CannotReverseCollectedPaymentError,
  CorrectionChainTooDeepError,
  DimensionValidationError,
  EntryAlreadyReversedError,
  EntryDateOutsideFiscalPeriodError,
  ImportVatWithoutBaseError,
  CorrectionBankAccountChangedError,
  DepreciationCorrectionOwnFlowError,
  K3TransitionCorrectionOwnFlowError,
  CurrencyRevaluationCorrectionOwnFlowError,
  OpeningBalanceCorrectionOwnFlowError,
  SalaryRunCorrectionOwnFlowError,
  MigratedDeductionHeldByRequestError,
  ReversalHookMissingError,
  SupplierInvoiceRegistrationHasPaymentsError,
  SupplierInvoiceRegistrationCreditedError,
  IssuedInvoiceStornoError,
  WithdrawnInvoiceStornoError,
  UnexplainedPaidStornoError,
  unexplainedPaidStornoDetails,
  BookedSalaryRunStornoError,
  RegisteredExpenseClaimStornoError,
  PaidExpenseClaimStornoError,
  CutoffCarryReversalDateError,
  KontantmetodCarryHasSettlementsError,
  FiscalPeriodNotFoundError,
  InvalidMappingResultError,
  JournalEntryNotBalancedError,
  JournalEntryNotFoundError,
  JournalLineBothSidesNonZeroError,
  JournalLineNegativeAmountError,
  CurrencyRevaluationAlreadyExistsError,
  MandatoryDimensionMissingError,
  MeaninglessCorrectionError,
  NoOpenPeriodForDateError,
  TargetPeriodClosedError,
  TargetPeriodLockedError,
  TransactionMissingSekValueError,
  TransactionLinesNotBalancedError,
  UnattendedCommitLimitExceededError,
  AccrualDraftPostedByScheduleError,
  MonthlyRevaluationCorrectionRefusedError,
  MonthlyRevaluationPostedInPairError,
  MonthlyRevaluationHalfStandsError,
  RevaluationDayNotOverError,
  revaluationDayNotOverDetails,
  MonthlyRevaluationStornoRefusedError,
  BookingReviewRequiredError,
  BookingReviewLimitError,
  isBookkeepingError,
} from '../bookkeeping/errors'

export type { StructuredErrorRemediation }

export interface StructuredError {
  code: string
  message_sv: string
  message_en: string
  remediation?: StructuredErrorRemediation
  /**
   * ALWAYS present. `true` → transient failure: the identical request may
   * succeed after a short backoff (pair with idempotency_key on staging
   * tools). `false` → permanent for these inputs: retrying is wasted work
   * until arguments or system state change. From the registry entry when the
   * code declares it; otherwise inferred by isTransientFailure().
   */
  retryable: boolean
}

// Postgres SQLSTATEs that indicate a transient condition: the same statement
// can succeed on retry without any input change.
const TRANSIENT_SQLSTATES = new Set([
  '40001', // serialization_failure
  '40P01', // deadlock_detected
  '57014', // query_canceled (statement timeout)
  '57P03', // cannot_connect_now
  '53300', // too_many_connections
  '53400', // configuration_limit_exceeded
  '55P03', // lock_not_available
  '08000', // connection_exception
  '08003', // connection_does_not_exist
  '08006', // connection_failure
])

const TRANSIENT_HTTP_STATUSES = new Set([408, 429, 502, 503, 504, 522, 524])

// Message-level signatures for transient failures. Tools commonly wrap DB
// errors as plain `Error(\`Database error: ${message}\`)`, losing the
// SQLSTATE: these patterns survive that wrapping.
const TRANSIENT_MESSAGE_PATTERNS = [
  /fetch failed/i,
  /ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|EAI_AGAIN/,
  /socket hang up/i,
  /deadlock detected/i,
  /could not serialize access/i,
  /canceling statement due to statement timeout/i,
  /connection terminated/i,
  /too many clients/i,
  /rate limit/i,
  /timed out/i,
  /aborted due to timeout/i,
  // Cloudflare's 524 page by its title, which is what a gateway page keeps
  // (lib/supabase/gateway-error-page.ts); its body's "timed out" is gone.
  /a timeout occurred/i,
]

/**
 * The platform's own error for a deadline that ran out: what a fetch rejects
 * with when it outlives AbortSignal.timeout. Its sentence ("The operation was
 * aborted due to timeout") names neither what was waited for nor what to do,
 * so it is answered with the sentences below; a timeout its thrower worded
 * (lib/http/fetch-with-timeout, or an error that wraps this one) keeps its
 * words. A call that got no answer may still have been carried out, hence
 * the check.
 */
function isPlatformTimeout(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'TimeoutError'
}
const TIMEOUT_MESSAGE_SV = 'En tjänst som behövs för det här svarade inte i tid. Försök igen om en stund.'
const TIMEOUT_MESSAGE_EN =
  'A service this request depends on did not answer in time. Retry after a short wait; if the request changes something, first check whether it already went through.'

export function isTransientFailure(error: unknown, message: string): boolean {
  if (typeof error === 'object' && error !== null) {
    const obj = error as Record<string, unknown>
    // A deadline that ran out, by the name the platform gives it (a
    // DOMException from AbortSignal.timeout) and lib/http/fetch-with-timeout
    // keeps. Read by name: the sentence differs by who raised it, and the
    // pattern above only catches the platform's once another error wraps it.
    if (obj.name === 'TimeoutError') return true
    const inner = typeof obj.error === 'object' && obj.error !== null ? (obj.error as Record<string, unknown>) : undefined
    for (const c of [obj.code, inner?.code]) {
      if (typeof c === 'string' && TRANSIENT_SQLSTATES.has(c)) return true
    }
    for (const s of [obj.status, obj.statusCode]) {
      if (typeof s === 'number' && TRANSIENT_HTTP_STATUSES.has(s)) return true
    }
  }
  return TRANSIENT_MESSAGE_PATTERNS.some((re) => re.test(message))
}

interface StructuredErrorOptions {
  /**
   * Optional: scope the agent attempted to use, for INSUFFICIENT_SCOPE remediation.
   */
  attemptedScope?: string
  /**
   * Optional: tool name being called, used in fallback remediation hints.
   */
  toolName?: string
}

/**
 * Pull a stable code out of various error shapes.
 */
/**
 * The shape of an application error code: upper-case words joined by
 * underscores, digits allowed inside a word (INVALID_K3_COMPONENTS). A
 * single word must be letters only, so a five-character SQLSTATE such as
 * P0002 that reached here is never taken for one.
 */
const APPLICATION_CODE = /^(?:[A-Z_]+|[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)$/

function extractCode(error: unknown): string | null {
  if (typeof error !== 'object' || error === null) return null

  const obj = error as Record<string, unknown>

  // Application conflicts use PT409 so PostgREST does not retry them as
  // serialization failures. Callers must refresh stale inputs first.
  if (obj.code === 'PT409') return conflictCode(obj.message)

  // Typed bookkeeping error: { code: 'JOURNAL_ENTRY_NOT_BALANCED', ... }
  if (typeof obj.code === 'string' && APPLICATION_CODE.test(obj.code)) {
    return obj.code
  }

  // Wrapped error: { error: { code: '...' } }
  if (typeof obj.error === 'object' && obj.error !== null) {
    const inner = obj.error as Record<string, unknown>
    if (inner.code === 'PT409') return conflictCode(inner.message)
    if (typeof inner.code === 'string' && APPLICATION_CODE.test(inner.code)) {
      return inner.code
    }
  }

  return null
}

// The refusals the database raises as plain text are read in
// lib/errors/database-refusal.ts, once, for every door.
function databaseRefusalCode(message: string): string | null {
  return databaseRefusal(message)?.code ?? null
}

/**
 * The database refused a write behind a lock: a locked or closed period (a
 * verifikat, or a document on one), the company lock date, or a locked
 * period's tax figures. Takes the thrown value or its message.
 */
export function isPeriodLockRefusal(error: unknown): boolean {
  if (error === null || error === undefined) return false
  const refusal = databaseRefusal(extractEnglishMessage(error))
  return refusal !== null && refusal.code !== 'SIE_IMPORT_UNFINISHED'
}

/** The company lock date (enforce_company_lock_date) refused it, not a period's own lock. */
export function isLockDateRefusal(error: unknown): boolean {
  if (error === null || error === undefined) return false
  return databaseRefusal(extractEnglishMessage(error))?.lockDate === true
}

/**
 * A thrown error may carry its own remediation when the fix depends on the
 * call site (which inbox item to repair, which tool re-stages it) and the
 * registry entry is shared with surfaces where that hint would be wrong.
 * Only a well-formed hint is honored; anything else falls back to the
 * registry.
 */
function extractRemediation(error: unknown): StructuredErrorRemediation | null {
  if (typeof error !== 'object' || error === null) return null
  const raw = (error as Record<string, unknown>).remediation
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  const hint = raw as Record<string, unknown>
  if (typeof hint.description !== 'string' || hint.description.trim() === '') return null
  return {
    description: hint.description,
    ...(typeof hint.tool === 'string' ? { tool: hint.tool } : {}),
    ...(typeof hint.resource === 'string' ? { resource: hint.resource } : {}),
    ...(typeof hint.args === 'object' && hint.args !== null && !Array.isArray(hint.args)
      ? { args: hint.args as Record<string, unknown> }
      : {}),
  }
}

/**
 * PostgREST answers PGRST116 when `.single()` gets anything but one row. Only
 * the zero-row case is "not found"; more than one row is a query bug and keeps
 * its generic code. `details` names the count when present ("The result
 * contains 0 rows"); without it, a lookup by id is the only shape that reaches
 * here, and an id matches at most one row.
 */
function isNoRowFromSingle(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  const obj = error as Record<string, unknown>
  if (obj.code !== 'PGRST116') return false
  const details = typeof obj.details === 'string' ? obj.details : ''
  return details === '' || /\b0 rows\b/.test(details)
}

function extractEnglishMessage(error: unknown): string {
  if (typeof error === 'string') return error
  if (error instanceof Error) return error.message
  if (typeof error === 'object' && error !== null) {
    const obj = error as Record<string, unknown>
    if (typeof obj.error === 'string') return obj.error
    if (typeof obj.message === 'string') return obj.message
    if (typeof obj.error === 'object' && obj.error !== null) {
      const inner = obj.error as Record<string, unknown>
      if (typeof inner.message === 'string') return inner.message
    }
  }
  return 'Unknown error'
}

const NO_ROW_MESSAGE_EN =
  'Not found: no record with that id exists in this company. Check the id, and company_id if the record belongs to another company.'

/**
 * What a thrown value is, as a registry code. The one decision behind every
 * door: errorResponse (REST, and v1 through it) and getStructuredError (MCP)
 * both take the code from here, so a failure answers the same code wherever
 * it surfaces. The doors differ only in their wording (the registry sentence
 * for REST, the thrown text for an agent) and their fallback name.
 */
export interface ErrorClassification {
  /** Registry code; UNKNOWN_ERROR when nothing identifies the failure. */
  code: string
  /** Structured context for the REST envelope (field issues, pgCode, the typed error's fields). */
  details?: Record<string, unknown>
  /** A sentence that replaces the registry's: the refusal's own, or the one its thrower wrote. */
  message_sv?: string
  message_en?: string
  /** Both messages were written for this failure (userFacing): nothing may reword them. */
  authored?: boolean
  remediation?: StructuredErrorRemediation
  /** The identical request may succeed after a backoff. */
  transient: boolean
}

function asDetails(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined
}

/** The field issues a VALIDATION_ERROR refusal carries (fieldValidationError, badArgument). */
function thrownIssues(error: unknown): Record<string, unknown> | undefined {
  const issues = (error as { issues?: unknown } | null)?.issues
  return Array.isArray(issues) && issues.length > 0 ? { issues } : undefined
}

/** The closing rates a revaluation or a close was refused for want of: both languages name each currency and day from them. */
function thrownMissingRates(error: unknown): Record<string, unknown> | undefined {
  const missingRates = (error as { missingRates?: unknown } | null)?.missingRates
  return Array.isArray(missingRates) && missingRates.length > 0 ? { missingRates } : undefined
}

export function classifyError(error: unknown): ErrorClassification {
  // Typed bookkeeping errors carry their own code and the fields behind it.
  if (isBookkeepingError(error)) {
    const { code, details } = extractBookkeepingDetails(error)
    // A refusal that names its record or its day in both sentences keeps them.
    const own = error instanceof UnexplainedPaidStornoError || error instanceof RevaluationDayNotOverError
      ? { message_sv: error.message, message_en: error.messageEn }
      : {}
    return { code, details: asDetails(details), ...own, transient: false }
  }

  // A Zod `.parse()` that threw past its call site. A parse of data the
  // server built itself is a server bug, not a caller mistake: such a site
  // must catch its own failure and throw INTERNAL_ERROR.
  if (isZodError(error) && Array.isArray(error.issues) && error.issues.length > 0) {
    const issues = error.issues.map((i) => ({ field: i.path.join('.'), message: i.message, code: i.code }))
    return { code: 'VALIDATION_ERROR', details: { issues }, transient: false }
  }

  // A `.single()` lookup that matched no row. 46 MCP tools read one record
  // that way, and a wrong or other-company id surfaced as UNKNOWN_ERROR with
  // "Något gick fel. Försök igen.", which tells an agent to retry a call
  // that can never succeed (get_inbox_item: 56 calls, 30 days).
  if (isNoRowFromSingle(error)) {
    return {
      code: 'NOT_FOUND',
      message_sv: getErrorEntry('NOT_FOUND')?.message_sv ?? 'Det gick inte att hitta. Det kan ha tagits bort: ladda om sidan.',
      message_en: NO_ROW_MESSAGE_EN,
      transient: false,
    }
  }

  // A delete the database refused because other rows still point at the row
  // (#2831): a code to branch on, English to act on and the way back.
  // details names the referencing table so an API client knows what holds it.
  const refusal = foreignKeyRefusal(error)
  if (refusal) {
    return {
      code: refusal.code,
      details: {
        ...(isPostgresError(error) ? { pgCode: error.code } : {}),
        ...(refusal.referencedBy ? { referenced_by: refusal.referencedBy } : {}),
        ...(refusal.register ? { register: refusal.register } : {}),
      },
      ...(refusal.message_sv ? { message_sv: refusal.message_sv } : {}),
      message_en: refusal.message_en,
      ...(refusal.remediation ? { remediation: refusal.remediation } : {}),
      transient: false,
    }
  }

  const message = extractEnglishMessage(error)
  const transient = isTransientFailure(error, message)

  if (isPostgresError(error)) {
    // A refusal one of our triggers names in its HINT: the code it answers.
    const hinted = hintedRefusalCode(error)
    if (hinted) return { code: hinted, details: { pgCode: error.code }, transient: false }
    // Application conflicts use PT409 so PostgREST does not retry them as
    // serialization failures. A serialization failure or a statement timeout
    // is the opposite: the same statement may succeed on retry.
    const code = isIgnoredTransactionJournalConstraint(error)
      ? 'TX_CATEGORIZE_IGNORED_CONFLICT'
      : error.code === 'PT409'
        ? conflictCode(error.message)
        : TRANSIENT_SQLSTATES.has(error.code)
          ? 'TRANSIENT_ERROR'
          : postgresCodeToStructured(error.code)
    if (code) return { code, details: { pgCode: error.code }, transient }
  }

  // A refusal its author wrote for the reader keeps that sentence in both
  // languages (Swedish, like the engine's other domain errors).
  // The throw site knows more than the registry when it attaches a hint.
  const remediation = extractRemediation(error)

  const spoken = userFacingCode(error)
  if (spoken) {
    return {
      code: spoken,
      message_sv: message,
      message_en: message,
      authored: true,
      ...(remediation ? { remediation } : {}),
      transient,
    }
  }

  const code = extractCode(error)
  if (code) {
    // An operation's refusal that brought both its sentences (OperationError).
    const messageEn = (error as { messageEn?: unknown }).messageEn
    return {
      code,
      ...(typeof messageEn === 'string' && messageEn ? { message_sv: message, message_en: messageEn } : {}),
      details: code === 'VALIDATION_ERROR' ? thrownIssues(error) : thrownMissingRates(error),
      ...(remediation ? { remediation } : {}),
      transient,
    }
  }

  const databaseCode = databaseRefusalCode(message)
  if (databaseCode) return { code: databaseCode, transient: false }

  // Nothing more specific matched but the failure is transient: the stable
  // TRANSIENT_ERROR code lets a client dispatch on it.
  if (!transient) return { code: 'UNKNOWN_ERROR', transient }
  return {
    code: 'TRANSIENT_ERROR',
    ...(isPlatformTimeout(error) ? { message_sv: TIMEOUT_MESSAGE_SV, message_en: TIMEOUT_MESSAGE_EN } : {}),
    transient,
  }
}

/**
 * Build a StructuredError for an arbitrary thrown value: the MCP door.
 *
 * Always returns a valid StructuredError; never throws.
 */
export function getStructuredError(
  error: unknown,
  options: StructuredErrorOptions = {}
): StructuredError {
  // A Zod parse names every field at fault in both languages, as a refusal
  // thrown with fieldValidationError does.
  if (isZodError(error) && Array.isArray(error.issues) && error.issues.length > 0) {
    return getStructuredError(fieldValidationError('Invalid arguments', zodErrorFieldIssues(error)), options)
  }

  const classified = classifyError(error)
  const { code } = classified
  const entry = getErrorEntry(code)
  // A typed error thrown without a sentence of its own (an empty message, or
  // only its code) would answer an agent "" or the bare code, and an empty one
  // "Något gick fel" in Swedish. The registry's sentences say what is wrong
  // and what to send instead (#3907).
  const thrown = extractEnglishMessage(error)
  const unworded = entry !== undefined && (thrown.trim() === '' || thrown === code)
  const message_en = classified.message_en ?? (unworded ? entry.message_en : thrown)
  // getErrorMessage skips the empty message of a thrown Error, and answers a
  // plain object { code, message: code } with that message: the bare code
  // again. An envelope { error: { code, message: '', details } } still goes
  // through it: it words the details (the debit and credit totals, the date).
  const said =
    classified.message_sv ??
    (unworded && thrown.trim() === '' && error instanceof Error ? '' : getErrorMessage(error))
  const message_sv = unworded && (said === '' || said === code) ? entry.message_sv : said

  let remediation = classified.remediation ?? entry?.remediation

  // Specialize INSUFFICIENT_SCOPE with the actual scope name when known.
  // Approve gets its own hint: it is never pre-ticked on the MCP consent page
  // (product decision 2026-10-03, issue #3408), so a default connection lacks
  // it, and the way forward is the review list in the app, or reconnecting
  // with it ticked (scopes cannot be added to an existing key).
  if (code === 'INSUFFICIENT_SCOPE' && options.attemptedScope && remediation) {
    remediation = {
      ...remediation,
      description: options.attemptedScope === 'pending_operations:approve'
        ? `This connection cannot approve or reject agent proposals: it was made without the "pending_operations:approve" scope (Godkänn). The user approves or rejects them in Accounted under ${PROPOSALS_PLACE}, or at /pending. To let the agent approve in chat, the user disconnects under Agenter > Koppla en agent (/settings/api) and connects again with Godkänn ticked.`
        : `The current API key does not have the "${options.attemptedScope}" scope. Mint a new key with that scope or add it to the existing key in API settings.`,
    }
  }

  // A refused AGI thrown with its details (the MCP staging door) is worded
  // from them, as buildResponse words the REST envelope.
  const agiIncomplete =
    code === 'AGI_INCOMPLETE_DATA' && !classified.authored
      ? agiIncompleteDataMessages((error as { details?: unknown } | null)?.details)
      : null

  return {
    code,
    message_sv: agiIncomplete?.message_sv ?? message_sv,
    message_en: agiIncomplete?.message_en ?? message_en,
    ...(remediation ? { remediation } : {}),
    // Registry declaration wins; otherwise the transient inference decides.
    // Always explicit: agents must never have to distinguish absent from false.
    retryable: entry?.retryable ?? classified.transient,
  }
}

// ────────────────────────────────────────────────────────────────────
// REST error envelope
// ────────────────────────────────────────────────────────────────────

export interface ErrorEnvelope {
  error: {
    code: string
    message: string
    message_en?: string
    remediation?: StructuredErrorRemediation
    requestId?: string
    details?: unknown
  }
}

interface ErrorResponseContext {
  requestId?: string
  /** Additional details to attach to the response for the user/agent. */
  details?: unknown
  /** When known, override the http status from the registry entry. */
  status?: number
  /**
   * Override the registry messages when the route computes a dynamic message
   * (e.g. interpolating a rolling year range). Provide both or neither so the
   * sv/en pair never drifts apart.
   */
  messageSv?: string
  messageEn?: string
}

interface MinimalLogger {
  error: (msg: string, ...args: unknown[]) => void
  warn?: (msg: string, ...args: unknown[]) => void
}

/**
 * 4xx outcomes are expected request failures (auth, validation, domain
 * guards) - log them at warn so Vercel's runtime-error clustering surfaces
 * only genuine 5xx. Falls back to error when the caller's logger has no warn.
 */
function logAtLevel(
  log: MinimalLogger,
  httpStatus: number,
  msg: string,
  ...args: unknown[]
): void {
  if (httpStatus < 500 && log.warn) log.warn(msg, ...args)
  else log.error(msg, ...args)
}

function entryFor(code: string): StructuredErrorEntry {
  return (
    getErrorEntry(code) ??
    getErrorEntry('INTERNAL_ERROR') ?? {
      httpStatus: 500,
      message_sv: 'Något gick fel. Försök igen.',
      message_en: 'Internal server error.',
    }
  )
}

function postgresCodeToStructured(code: string): string | null {
  switch (code) {
    case '23505':
    case '23503':
    case '23514':
    case '22P02':
    case '22003':
      return 'VALIDATION_ERROR'
    case '23502':
      return 'VALIDATION_ERROR'
    case '42501':
      return 'FORBIDDEN'
    case '42P01':
    case 'P0002':
      return 'NOT_FOUND'
    case '40001':
    case '40P01':
    case 'PT409':
      return 'CONFLICT'
    default:
      return null
  }
}

function isZodError(err: unknown): err is ZodError {
  return err instanceof ZodError || (err instanceof Error && err.name === 'ZodError')
}

function isPostgresError(err: unknown): err is { code: string; message: string } {
  return (
    typeof err === 'object' &&
    err !== null &&
    typeof (err as { code?: unknown }).code === 'string' &&
    /^[0-9A-Z]{5}$/.test((err as { code: string }).code)
  )
}

/**
 * The refusals our own triggers raise with a HINT that names them (RAISE ...
 * USING HINT), by that hint: the registry code each one answers at every door
 * instead of a bare 23514. Migration 20261213235400:
 *   - expense_claim_in_bank_payment: a claim a bank payment holds is deleted,
 *     changed or put on a payslip (expense_claim_bank_payment_hold,
 *     salary_line_items_bank_payment_hold).
 *   - expense_payout_claim_gone: an utlägg payment is approved or signed after
 *     one of its claims was removed or paid (freeze_expense_payout_payment_order).
 * Migration 20261223161507:
 *   - account_in_vat_registration: an account of a VAT registration in another
 *     country is given a Swedish VAT code, momsruta or OSS country, or placed
 *     in a second registration.
 *   - account_has_vat_code: an account that already has one of those is placed
 *     in a registration.
 *   - vat_registration_not_found: save_vat_registration names no registration
 *     of the company.
 */
const HINTED_REFUSALS: Readonly<Record<string, string>> = {
  expense_claim_in_bank_payment: 'EXPENSE_CLAIM_IN_BANK_PAYMENT',
  expense_payout_claim_gone: 'EXPENSE_BANK_PAYMENT_CLAIM_GONE',
  account_in_vat_registration: 'ACCOUNT_IN_VAT_REGISTRATION',
  account_has_vat_code: 'ACCOUNT_HAS_VAT_CODE',
  vat_registration_not_found: 'VAT_REGISTRATION_NOT_FOUND',
}

/** The registry code of a refusal one of our triggers named in its HINT, or null. */
export function hintedRefusalCode(error: unknown): string | null {
  const hint = typeof error === 'object' && error !== null ? (error as { hint?: unknown }).hint : undefined
  return typeof hint === 'string' ? (HINTED_REFUSALS[hint] ?? null) : null
}

export function isIgnoredTransactionJournalConstraint(error: unknown): boolean {
  return (
    isPostgresError(error) &&
    /transactions_is_ignored_no_journal_entry/i.test(error.message)
  )
}

/**
 * Build the canonical REST error envelope for any thrown value. The code is
 * classifyError's, so REST, v1 and MCP answer the same code for the same
 * failure. Only registered codes are part of the REST contract: an
 * unregistered or unidentified failure is the INTERNAL_ERROR (500) it always
 * was. The messages are the registry's, unless the failure brought its own.
 *
 * Always logs the underlying error (no silent error returns). The caller
 * must pass a logger so the request id propagates to the log line.
 */
export function errorResponse(
  err: unknown,
  log: MinimalLogger,
  ctx: ErrorResponseContext = {},
): NextResponse {
  const classified = classifyError(err)
  const code =
    classified.code !== 'UNKNOWN_ERROR' && getErrorEntry(classified.code) ? classified.code : 'INTERNAL_ERROR'
  const registered = entryFor(code)
  // The failure's own sentences and hint only speak for the code they came with.
  const own = code === classified.code ? classified : undefined
  const entry: StructuredErrorEntry = {
    ...registered,
    httpStatus: ctx.status ?? registered.httpStatus,
    message_sv: own?.message_sv ?? registered.message_sv,
    message_en: own?.message_en ?? registered.message_en,
    remediation: own?.remediation ?? registered.remediation,
  }
  const pgCode = classified.details?.pgCode
  if (code === 'INTERNAL_ERROR') {
    log.error('unhandled error', toError(err), {
      requestId: ctx.requestId,
      ...(pgCode ? { pgCode } : {}),
    })
  } else {
    logAtLevel(log, entry.httpStatus, code, toError(err), {
      requestId: ctx.requestId,
      ...(pgCode ? { pgCode } : {}),
    })
  }
  // A typed bookkeeping error's details are canonical and stand alone; any
  // other failure's details take the route's extra context alongside.
  const details = own?.details
    ? isBookkeepingError(err)
      ? own.details
      : mergeDetails(own.details, ctx.details)
    : ctx.details
  return buildResponse(code, entry, ctx.requestId, details, own?.authored === true)
}

function mergeDetails(
  base: Record<string, unknown>,
  extra: unknown,
): Record<string, unknown> {
  if (extra && typeof extra === 'object' && !Array.isArray(extra)) {
    return { ...base, ...(extra as Record<string, unknown>) }
  }
  return base
}

/**
 * The registry code and structured details of a typed bookkeeping error, as
 * errorResponse answers them. Exported for a route that keeps both but writes
 * the message itself.
 */
export function extractBookkeepingDetails(err: unknown): { code: string; details?: unknown } {
  if (err instanceof AccountsNotInChartError) {
    return { code: err.code, details: { account_numbers: err.accountNumbers } }
  }
  if (err instanceof JournalEntryNotBalancedError) {
    return {
      code: err.code,
      details: { totalDebit: err.totalDebit, totalCredit: err.totalCredit, kind: err.kind },
    }
  }
  // Both malformed-line errors. Without an arm here they fell through to the
  // INTERNAL_ERROR default this function ended in, and a caller-side mistake
  // surfaced as a 500 on /api/v1; the negative-amount arm was missing for the
  // same reason.
  if (
    err instanceof JournalLineNegativeAmountError ||
    err instanceof JournalLineBothSidesNonZeroError
  ) {
    return {
      code: err.code,
      details: {
        accountNumber: err.accountNumber,
        debitAmount: err.debitAmount,
        creditAmount: err.creditAmount,
      },
    }
  }
  if (err instanceof FiscalPeriodNotFoundError) return { code: err.code }
  if (err instanceof EntryDateOutsideFiscalPeriodError) {
    return {
      code: err.code,
      details: {
        entryDate: err.entryDate,
        periodName: err.periodName,
        periodStart: err.periodStart,
        periodEnd: err.periodEnd,
      },
    }
  }
  if (err instanceof JournalEntryNotFoundError) return { code: err.code }
  if (err instanceof CannotReverseNonPostedError) {
    return { code: err.code, details: { currentStatus: err.currentStatus } }
  }
  if (err instanceof CannotReverseStornoError) {
    return { code: err.code, details: { sourceType: err.sourceType } }
  }
  if (err instanceof CannotReverseCollectedPaymentError) return { code: err.code }
  if (err instanceof CannotCorrectNonPostedError) {
    return { code: err.code, details: { currentStatus: err.currentStatus } }
  }
  if (err instanceof CannotCancelNonDraftError) {
    return { code: err.code, details: { currentStatus: err.currentStatus } }
  }
  // Without this arm a draft edit of a posted entry fell through to the
  // INTERNAL_ERROR default (500) instead of the registry's 409.
  if (err instanceof CannotEditNonDraftError) {
    return { code: err.code, details: { currentStatus: err.currentStatus } }
  }
  if (err instanceof EntryAlreadyReversedError) return { code: err.code }
  if (err instanceof MigratedDeductionHeldByRequestError) {
    return { code: err.code, details: { invoiceId: err.invoiceId } }
  }
  if (err instanceof ReversalHookMissingError) {
    return { code: err.code, details: { sourceType: err.sourceType } }
  }
  // The storno a register refuses before anything is written
  // (lib/composition/reversal-hooks.ts), with the record the registry's next
  // step names. Without these arms the refusals fell through to the
  // INTERNAL_ERROR default this function ended in: a 500 that said neither
  // why the storno was refused nor what to do instead.
  if (
    err instanceof SupplierInvoiceRegistrationHasPaymentsError ||
    err instanceof SupplierInvoiceRegistrationCreditedError
  ) {
    return { code: err.code, details: { supplierInvoiceId: err.supplierInvoiceId } }
  }
  if (err instanceof IssuedInvoiceStornoError) {
    return { code: err.code, details: { invoiceId: err.invoiceId } }
  }
  if (err instanceof WithdrawnInvoiceStornoError) {
    return { code: err.code, details: { invoiceId: err.invoiceId, invoiceStatus: err.invoiceStatus } }
  }
  if (err instanceof UnexplainedPaidStornoError) {
    return { code: err.code, details: unexplainedPaidStornoDetails(err) }
  }
  if (err instanceof BookedSalaryRunStornoError) {
    return { code: err.code, details: { salaryRunId: err.salaryRunId } }
  }
  if (err instanceof RegisteredExpenseClaimStornoError || err instanceof PaidExpenseClaimStornoError) {
    return { code: err.code, details: { expenseClaimId: err.expenseClaimId } }
  }
  // The same for a kontantmetod year-end carry (kontantmetod-carry-guard.ts).
  if (err instanceof CutoffCarryReversalDateError) {
    return { code: err.code, details: { carryDate: err.carryDate, reversalDate: err.reversalDate } }
  }
  if (err instanceof KontantmetodCarryHasSettlementsError) {
    return { code: err.code, details: { invoiceId: err.invoiceId } }
  }
  if (err instanceof CurrencyRevaluationAlreadyExistsError) return { code: err.code }
  if (err instanceof InvalidMappingResultError) {
    return {
      code: err.code,
      details: { debitAccount: err.debitAccount, creditAccount: err.creditAccount },
    }
  }
  if (err instanceof TransactionMissingSekValueError) {
    return {
      code: err.code,
      details: { transactionId: err.transactionId, currency: err.currency, date: err.date },
    }
  }
  if (err instanceof TransactionLinesNotBalancedError) {
    return {
      code: err.code,
      details: {
        transactionId: err.transactionId,
        totalDebit: err.totalDebit,
        totalCredit: err.totalCredit,
        fromLinePattern: err.fromLinePattern,
      },
    }
  }
  // The two numbers the remediation refers to, as the staged-operation
  // refusal carries them (pending-operations/commit.ts).
  if (err instanceof UnattendedCommitLimitExceededError) {
    return { code: err.code, details: { attempted: err.attempted, limit: err.limit } }
  }
  if (err instanceof BookingReviewRequiredError) {
    return { code: err.code, ...(err.journalEntryId ? { details: { journal_entry_id: err.journalEntryId } } : {}) }
  }
  if (err instanceof AccrualDraftPostedByScheduleError) {
    return { code: err.code, ...(err.journalEntryId ? { details: { journal_entry_id: err.journalEntryId } } : {}) }
  }
  if (err instanceof MonthlyRevaluationPostedInPairError || err instanceof MonthlyRevaluationCorrectionRefusedError) {
    return { code: err.code, details: { journal_entry_id: err.journalEntryId } }
  }
  if (err instanceof MonthlyRevaluationStornoRefusedError) {
    return { code: err.code, details: monthlyRevaluationStornoRefusedDetails(err) }
  }
  if (err instanceof MonthlyRevaluationHalfStandsError) {
    return { code: err.code, details: monthlyRevaluationHalfStandsDetails(err) }
  }
  if (err instanceof RevaluationDayNotOverError) {
    return { code: err.code, details: revaluationDayNotOverDetails(err) }
  }
  if (err instanceof BookingReviewLimitError) {
    return { code: err.code, details: { amount_sek: err.amountSek, limit_sek: err.limitSek } }
  }
  if (err instanceof MeaninglessCorrectionError) {
    return { code: err.code, details: { reason: err.reason } }
  }
  if (err instanceof CorrectionChainTooDeepError) {
    return {
      code: err.code,
      details: { depth: err.depth, chainRootVoucher: err.chainRootVoucher },
    }
  }
  if (err instanceof DimensionValidationError) {
    return { code: err.code, details: { issues: err.issues } }
  }
  if (err instanceof ImportVatWithoutBaseError) {
    return { code: err.code, details: { import_vat_accounts: err.importVatAccounts } }
  }
  if (err instanceof CorrectionBankAccountChangedError) {
    return { code: err.code, details: { bank_account: err.bankAccount, moved_to: err.movedTo } }
  }
  // The register whose own flow corrects the verifikat (own-correction-flow.ts).
  if (err instanceof OpeningBalanceCorrectionOwnFlowError) {
    return { code: err.code, details: { fiscalPeriodId: err.fiscalPeriodId } }
  }
  if (err instanceof SalaryRunCorrectionOwnFlowError) {
    return { code: err.code, details: { salaryRunId: err.salaryRunId } }
  }
  if (err instanceof DepreciationCorrectionOwnFlowError) {
    return { code: err.code, details: { assetId: err.assetId } }
  }
  if (err instanceof K3TransitionCorrectionOwnFlowError || err instanceof CurrencyRevaluationCorrectionOwnFlowError) {
    return { code: err.code, details: { journal_entry_id: err.journalEntryId } }
  }
  // Without this arm a required-dimension refusal (account_dimension_rules)
  // fell through to the INTERNAL_ERROR default: a 500 that never said which
  // account needs which dimension, so the user could not fix the tag.
  if (err instanceof MandatoryDimensionMissingError) {
    return { code: err.code, details: { violations: err.violations } }
  }
  if (err instanceof NoOpenPeriodForDateError) {
    return { code: err.code, details: { date: err.date } }
  }
  if (err instanceof TargetPeriodClosedError) {
    return { code: err.code, details: { date: err.date } }
  }
  if (err instanceof TargetPeriodLockedError) {
    return { code: err.code, details: { date: err.date, lockDate: err.lockDate } }
  }
  if (err instanceof AccruedCostPeriodInvalidError || err instanceof AccruedIncomePeriodInvalidError) {
    return {
      code: err.code,
      details: { periodStart: err.periodStart, periodEnd: err.periodEnd, invoiceDate: err.invoiceDate },
    }
  }
  if (err instanceof AccruedCostPeriodLockedError || err instanceof AccruedIncomePeriodLockedError) {
    return { code: err.code, details: { blocked: err.blocked } }
  }
  if (err instanceof DeferralPeriodPastError) {
    return { code: err.code, details: deferralPeriodPastDetails(err) }
  }
  if (err instanceof BookkeepingDatabaseError) {
    return {
      code: err.code,
      details: {
        operation: err.operation,
        ...(err.pgCode ? { pgCode: err.pgCode } : {}),
        ...(err.postedEntryId ? { journal_entry_id: err.postedEntryId } : {}),
        ...(err.postedVoucher ? { voucher: err.postedVoucher } : {}),
      },
    }
  }
  // A typed bookkeeping error answers as itself. The arms above add what a
  // class carries beside its code; one that carries nothing
  // (CutoffCarryCorrectionRefusedError), or that joins isBookkeepingError
  // before it has an arm, still answers its own code here, and with it the
  // registry's status and sentence. This used to be INTERNAL_ERROR for any
  // class without an arm, although the guard had just named it a refusal.
  const own = isBookkeepingError(err) ? (err as { code?: unknown }).code : undefined
  return { code: typeof own === 'string' ? own : 'INTERNAL_ERROR' }
}

function buildResponse(
  code: string,
  entry: StructuredErrorEntry,
  requestId: string | undefined,
  details: unknown,
  /**
   * The messages on `entry` were written for THIS failure rather than looked up
   * from the registry, so nothing may replace them. Explicit rather than
   * inferred: comparing against the registry entry would also silently swallow
   * an authored sentence that happens to read like the canned one.
   */
  authoredMessage = false,
): NextResponse {
  const body: ErrorEnvelope = {
    error: {
      code,
      message: entry.message_sv,
      message_en: entry.message_en,
      ...(entry.remediation ? { remediation: entry.remediation } : {}),
      ...(requestId ? { requestId } : {}),
      ...(details !== undefined ? { details } : {}),
    },
  }
  // Consumers that read only error.message need the same actionable summary
  // as the app. Keep the full issues array and stable code for API clients.
  //
  // Never over an authored message. This branch rewrites both locales from the
  // issue list, and an error marked user-facing arrives here with the sentence
  // its author wrote in exactly those fields: a VALIDATION_ERROR carrying
  // `details.issues` would have had that sentence replaced by a field summary,
  // which is the single thing this whole path exists to prevent. Not reachable
  // today (no marked error populates `issues`), and guarded rather than left to
  // the next caller that pairs the two.
  if (!authoredMessage && code === 'VALIDATION_ERROR' && Array.isArray((details as { issues?: unknown } | undefined)?.issues)) {
    body.error.message = getErrorMessage(body, { locale: 'sv' })
    body.error.message_en = getErrorMessage(body, { locale: 'en' })
  }
  // A refused revaluation or close names the closing rate it waits for: the
  // year-end page shows error.message. The English sentence points at details.
  if (!authoredMessage && code === 'FX_CLOSING_RATE_UNAVAILABLE' && thrownMissingRates(details)) {
    body.error.message = getErrorMessage(body, { locale: 'sv' })
  }
  // The same for a refused supplier invoice: the sentence for its
  // details.reason, so a v1 client and the dashboard read which rule refused
  // it, not one sentence for all of them (#96).
  const invalidInput = !authoredMessage && code === 'SI_CREATE_INVALID_INPUT' ? siCreateInvalidInputMessages(details) : null
  if (invalidInput) {
    body.error.message = invalidInput.message_sv
    body.error.message_en = invalidInput.message_en
  }
  // A match on a booked bank row names the verifikat that books it
  // (accounted#58), on every door that answers with the code.
  const alreadyBooked = !authoredMessage
    ? (bankRowAlreadyBookedMessages(code, details) ?? matchSiAfterStornoMessages(code, details))
    : null
  if (alreadyBooked) {
    body.error.message = alreadyBooked.message_sv
    body.error.message_en = alreadyBooked.message_en
  }
  // A refused AGI names only what it lacks (details.missing_fields, or the
  // generator's own sentence), not every field an AGI could lack.
  const agiIncomplete = !authoredMessage && code === 'AGI_INCOMPLETE_DATA' ? agiIncompleteDataMessages(details) : null
  if (agiIncomplete) {
    body.error.message = agiIncomplete.message_sv
    body.error.message_en = agiIncomplete.message_en
  }
  // A refused Peppol registration says what the access point refused
  // (details.code, e.g. the id is published with another operator) and what
  // to do, the same sentence the settings page shows under the switch, not
  // the verdict's "contact support".
  const peppolRefusal = !authoredMessage ? peppolRefusalMessages(code, details) : null
  if (peppolRefusal) {
    body.error.message = peppolRefusal.message_sv
    body.error.message_en = peppolRefusal.message_en
  }
  const res = NextResponse.json(body, { status: entry.httpStatus })
  if (requestId) res.headers.set('X-Request-Id', requestId)
  if (entry.retryAfterSeconds !== undefined) res.headers.set('Retry-After', String(entry.retryAfterSeconds))
  return res
}

/**
 * The bank's or provider's own code a refusal carries in its details: the log
 * line names it too, not only the response (a generic PAYMENT_PROVIDER_REFUSED
 * says nothing about which refusal it was).
 */
function providerCodeOf(details: unknown): { provider_code?: string } {
  if (!details || typeof details !== 'object' || Array.isArray(details)) return {}
  const code = (details as { provider_code?: unknown }).provider_code
  return typeof code === 'string' && code !== '' ? { provider_code: code } : {}
}

/**
 * Construct an envelope-shaped error directly from a code (when the route
 * already knows the failure mode). Skips dispatch: useful inside a handler
 * that wants the standard shape without throwing.
 */
export function errorResponseFromCode(
  code: string,
  log: MinimalLogger,
  ctx: ErrorResponseContext & {
    reason?: string
    /**
     * Replaces the registry's next step, with messageSv/messageEn, when a door
     * keeps a code it has published but speaks another entry's answer (v1
     * documents.link: PERIOD_LOCKED with DOC_UPLOAD_PERIOD_LOCKED's).
     */
    remediation?: StructuredErrorRemediation
  } = {},
): NextResponse {
  const entry = entryFor(code)
  const status = ctx.status ?? entry.httpStatus
  logAtLevel(log, status, code, ctx.reason ?? entry.message_en, { requestId: ctx.requestId, ...providerCodeOf(ctx.details) })
  return buildResponse(
    code,
    {
      ...entry,
      httpStatus: status,
      ...(ctx.messageSv ? { message_sv: ctx.messageSv } : {}),
      ...(ctx.messageEn ? { message_en: ctx.messageEn } : {}),
      ...(ctx.remediation ? { remediation: ctx.remediation } : {}),
    },
    ctx.requestId,
    ctx.details,
    Boolean(ctx.messageSv || ctx.messageEn),
  )
}
