import type { SupabaseClient } from '@supabase/supabase-js'
import { createExtensionContext } from '@/lib/extensions/context-factory'
import type {
  SkvUnreadView,
  SkvVatDeclarationStatusInput,
  SkvVatDeclarationStatusResult,
} from '@/lib/skatteverket/declaration-status'
import { skvRequestWithAuth, SkatteverketAuthError, skvUnreachable, skvUnavailableAnswer } from './api-client'
import { resolveReadAuth } from './resolve-auth'
import { resolveRedovisare, resolveRedovisningsperiodForStatus } from './declaration-prep'
import { skvAuthCodeToStructured } from './error-map'
import { isSkatteverketEnabled } from '@/lib/skatteverket/enabled'
import { recordVatFilingConfirmed } from '@/lib/vat/filing-record-store'
import { readVatFilings, vatFilingAfterLock, vatLockOf, type VatLock } from '@/lib/skatteverket/inlamnat'
import { recordVatDecision } from '@/lib/reports/vat-skatteverket-decisions'
import { createServiceClient } from '@/lib/supabase/server'
import { getErrorMessage } from '@/lib/errors/get-error-message'

/**
 * Registry-resolved read service for filed momsdeklarationer (issue #1663).
 *
 * Fetches Skatteverket's /inlamnat (the declaration as submitted) and/or
 * /beslutat (the beslut) views for one period, so API consumers (v1 REST) can
 * compare their books against actually-filed data. Read-only on SKV's side.
 * Locally it writes the regulator audit rows, the beslut it read
 * (fetchDeclarationView below) and, for a declaration this app locked for
 * signing that Skatteverket now has on file, the period's confirmed filing
 * record (confirmLockedSubmission below, crm#1607).
 *
 * Auth follows the company-scoped read model (#1673, resolve-auth.ts): the
 * caller's own token when they connected, otherwise any other member's active
 * token, otherwise system credentials with a verified ombud grant. The fetched
 * declaration belongs to the company, not to whoever pressed "Anslut". The
 * audit rows (one per view, written by the transport) name the caller.
 *
 * Error contract: known failure modes (no answer from Skatteverket included)
 * return `{ ok: false, code, http_status, error }` with structured codes so
 * the v1 route maps them deterministically;
 * unexpected errors are thrown and handled by the route wrapper.
 *
 * With state 'both' the filing is read first. When it is on file and the
 * beslut read then fails in a known way, the filing is still answered, with
 * `decidedUnread` naming what is missing. With nothing on file the whole read
 * fails as before: both parts empty is the answer for a period Skatteverket
 * has nothing on, and an unread beslut cannot say that.
 */
export async function fetchVatDeclarationStatus(
  supabase: SupabaseClient,
  userId: string,
  companyId: string,
  input: SkvVatDeclarationStatusInput,
): Promise<SkvVatDeclarationStatusResult> {
  // Direct service calls bypass the HTTP dispatcher's SKATTEVERKET_ENABLED
  // gate (app/api/extensions/ext/[...path]/route.ts), so check the flag here:
  // same reasoning as the commit services in index.ts.
  if (!isSkatteverketEnabled()) {
    return {
      ok: false,
      code: 'EXTENSION_DISABLED',
      http_status: 503,
      error: 'Kopplingen till Skatteverket är inte aktiverad i den här installationen.',
    }
  }

  const state = input.state ?? 'both'
  const ctx = createExtensionContext(supabase, userId, companyId, 'skatteverket')

  let redovisare: string
  try {
    redovisare = await resolveRedovisare(supabase, companyId)
  } catch (err) {
    // Missing org number in company settings: a configuration problem the
    // caller can fix, not a server error. In Swedish, as this door has always
    // answered it: the refusal's own text (SKV_ORG_NUMBER_MISSING) is English.
    return {
      ok: false,
      code: 'VALIDATION_ERROR',
      http_status: 400,
      error:
        err instanceof Error ? getErrorMessage(err) : 'Organisationsnummer saknas i företagsinställningar',
    }
  }

  try {
    // Same räkenskapsår-aware resolution as buildMomsuppgift, so the period
    // identifier matches what was filed (helårsmoms: FY-end month).
    const { redovisningsperiod, notInBooks } = await resolveRedovisningsperiodForStatus(supabase, companyId, {
      periodType: input.periodType, year: input.year, period: input.period,
    })

    const resolved = await resolveReadAuth(supabase, companyId, {
      requires: 'moms_ombud',
      userId,
    })
    if (!resolved.ok) {
      return {
        ok: false,
        code: 'SKATTEVERKET_NOT_CONNECTED',
        http_status: 401,
        error:
          resolved.reason === 'needs_reconsent'
            ? 'Anslutningen till Skatteverket behöver förnyas: Skatteverkets personliga inloggning räcker i ungefär tio timmar, så det här är normalt. Be användaren ansluta igen med BankID under Inställningar → Källor → Skatteverket. Bara en person kan göra det; försök inte igen förrän användaren bekräftat.'
            : 'Inte ansluten till Skatteverket. Be användaren ansluta med BankID under Inställningar → Källor → Skatteverket.',
      }
    }

    const fetchView = (view: 'inlamnat' | 'beslutat') =>
      fetchDeclarationView(resolved.auth, { view, companyId, userId, redovisare, redovisningsperiod }, ctx.log)

    let submitted: unknown = null
    let decided: unknown = null
    let decidedUnread: SkvUnreadView | null = null
    if (state === 'submitted' || state === 'both') {
      const result = await fetchView('inlamnat')
      if (!result.ok) return result.failure
      submitted = result.body
    }
    if (state === 'decided' || state === 'both') {
      let result: DeclarationViewFetch
      try {
        result = await fetchView('beslutat')
      } catch (err) {
        const failure = knownReadFailure(err, ctx.log)
        if (!failure) throw err
        result = { ok: false, failure }
      }
      if (result.ok) {
        decided = result.body
      } else if (vatDeclarationOnFile(submitted, null)) {
        decidedUnread = { code: result.failure.code, error: result.failure.error }
      } else {
        return result.failure
      }
    }

    // A year only the filing record holds may have been declared under another
    // month: nothing on file under this one leaves it refused, never "not filed".
    if (notInBooks && !vatDeclarationOnFile(submitted, decided)) throw notInBooks

    // A declaration this app locked for signing rides along with its lock, as
    // on /declaration/submitted: the answer lists every filing of the period,
    // and only one made after the lock is its signature (vatFilingAfterLock).
    let lock: VatLock | null = null
    if (vatDeclarationOnFile(submitted, decided)) {
      // Best effort: the answer is Skatteverket's, and a failed local read or
      // write must not hide it. The cron still reconciles a period left behind.
      try {
        const stored = await ctx.settings.get<unknown>(`submission_${redovisningsperiod}`)
        lock = vatLockOf(stored)
        await confirmLockedSubmission(supabase, companyId, stored, submitted)
      } catch (err) {
        ctx.log.warn('skv declaration-status: recording the confirmed filing failed', {
          message: err instanceof Error ? err.message : String(err),
        })
      }
    }

    return {
      ok: true, redovisare, redovisningsperiod, submitted, decided,
      ...(decidedUnread ? { decidedUnread } : {}),
      ...(lock ? { lock } : {}),
    }
  } catch (err) {
    const failure = knownReadFailure(err, ctx.log)
    if (failure) return failure
    throw err
  }
}

/** A thrown read failure this service answers with a structured code; null for any other error. */
function knownReadFailure(
  err: unknown,
  log: { warn: (message: string, ...rest: unknown[]) => void },
): Extract<SkvVatDeclarationStatusResult, { ok: false }> | null {
  if (err instanceof SkatteverketAuthError) {
    const mapped = skvAuthCodeToStructured(err.code)
    return { ok: false, code: mapped.code, http_status: mapped.httpStatus, error: err.message }
  }
  // No answer from Skatteverket (the transport's timeout, or no connection)
  // is a failure with a code, like the ones above: thrown, it reached an
  // agent as UNKNOWN_ERROR and the v1 route as a 500.
  if (skvUnreachable(err)) {
    log.warn('skv declaration-status: no answer from Skatteverket', {
      cause: err.cause instanceof Error ? err.cause.message : String(err.cause),
    })
    const answer = skvUnavailableAnswer()
    return { ok: false, code: answer.code, http_status: answer.httpStatus, error: answer.messageSv }
  }
  return null
}

/**
 * Whether Skatteverket has a declaration on file for the period: /inlamnat or
 * /beslutat answered a body (nothing on file is a 404, read as null). One
 * test for the readers of fetchVatDeclarationStatus's answer: the filing is
 * recorded on it here, and the MCP status tool offers the lock on it unless
 * a declaration locked here still waits for its signature.
 */
export function vatDeclarationOnFile(submitted: unknown, decided: unknown): boolean {
  return Boolean(submitted || decided)
}

/**
 * Record the filing of a declaration this app locked for signing, once
 * Skatteverket has it on file: the write the kvittens cron makes for the same
 * `draft_locked` state, made at the status check that follows BankID signing
 * instead of up to two hours later on the cron (crm#1607). Without it the
 * Moms page's filing step and list_vat_filings stayed open after a confirmed
 * kvittens.
 *
 * The cadence comes from the stored state, never from the caller: monthly 3,
 * quarterly 1 and yearly can share one redovisningsperiod, and a confirmed
 * record cannot be unmarked, so a caller asking with the wrong cadence must
 * not file a period that was never filed. A period filed outside this app has
 * no locked state and is left alone, as the cron leaves it. The state's flip
 * to 'signed' and the kvittens email stay with the cron, which finds this row
 * still locked and records nothing twice (recordVatFilingConfirmed is a no-op
 * on a confirmed period).
 *
 * The record keeps the kvittensnummer and filing time of the filing that
 * files the period: the one made after the lock once it is signed, otherwise
 * the newest one on file (the filing a locked correction corrects).
 */
async function confirmLockedSubmission(
  supabase: SupabaseClient,
  companyId: string,
  raw: unknown,
  submitted: unknown,
): Promise<void> {
  const state = (typeof raw === 'string' ? JSON.parse(raw) : raw) as {
    status?: unknown
    periodType?: unknown
    year?: unknown
    period?: unknown
  } | null
  if (state?.status !== 'draft_locked') return
  const { periodType } = state
  if (periodType !== 'monthly' && periodType !== 'quarterly' && periodType !== 'yearly') return
  const year = Number(state.year)
  const period = periodType === 'yearly' ? 1 : Number(state.period)
  if (!year || !period) return
  const filings = readVatFilings(submitted)
  const lock = vatLockOf(state)
  const filing = (lock ? vatFilingAfterLock(filings, lock) : null) ?? filings[0] ?? null
  await recordVatFilingConfirmed(
    supabase,
    companyId,
    { periodType, year, period },
    filing ? { reference: filing.kvittensnummer, filedAt: filing.filedAt } : {},
  )
}

export type DeclarationViewFetch =
  | { ok: true; body: unknown }
  | { ok: false; failure: Extract<SkvVatDeclarationStatusResult, { ok: false }> }

/**
 * One filed-declaration view from Skatteverket: /inlamnat (as filed) or
 * /beslutat (the beslut), for the v1 read service above and the dashboard's
 * /declaration/submitted and /declaration/decided routes alike.
 *
 * 404 means "nothing on file for the period": a normal answer (body null),
 * not an upstream failure. A 2xx with an unreadable body is recorded as
 * skv_error (expectJson) and fails as SKATTEVERKET_API_ERROR. The upstream
 * body is logged server-side only: forwarding it would leak Skatteverket
 * system details, so the caller gets the status and a generic sentence.
 *
 * A beslut read here is kept (lib/reports/vat-skatteverket-decisions.ts): which
 * periods Skatteverket decided on their own places a helårsmoms period after
 * a switch from shorter periods. Best effort: the answer is Skatteverket's
 * either way, and the next read keeps it.
 */
export async function fetchDeclarationView(
  auth: Parameters<typeof skvRequestWithAuth>[0],
  args: {
    view: 'inlamnat' | 'beslutat'
    companyId: string
    userId: string
    redovisare: string
    redovisningsperiod: string
  },
  log: { warn: (message: string, ...rest: unknown[]) => void },
): Promise<DeclarationViewFetch> {
  const { view, companyId, userId, redovisare, redovisningsperiod } = args
  const res = await skvRequestWithAuth(auth, 'GET', `/${view}/${redovisare}/${redovisningsperiod}`, {
    endpoint: view,
    companyId,
    userId,
    agRegistreradId: redovisare,
    redovisningsperiod,
    okStatuses: [404],
    expectJson: true,
  })
  let body: unknown = null
  let bodyUnparseable = false
  if (res.ok) {
    try {
      body = await res.json()
    } catch {
      bodyUnparseable = true
    }
  }
  if (res.status === 404) return { ok: true, body: null }
  if (!res.ok || bodyUnparseable) {
    const text = bodyUnparseable ? '<2xx body was not valid JSON>' : await res.text().catch(() => '')
    log.warn('skv declaration-status upstream error', { view, status: res.status, body: text.slice(0, 500) })
    return {
      ok: false,
      failure: {
        ok: false,
        code: 'SKATTEVERKET_API_ERROR',
        http_status: 502,
        error: bodyUnparseable
          ? 'Skatteverket svarade med ett svar som inte kunde tolkas.'
          : `Skatteverket svarade med ${res.status}.`,
      },
    }
  }
  if (view === 'beslutat' && body !== null) {
    try {
      await recordVatDecision(createServiceClient(), companyId, redovisningsperiod, body)
    } catch (err) {
      log.warn('skv declaration-status: keeping the beslut failed', {
        redovisningsperiod,
        message: err instanceof Error ? err.message : String(err),
      })
    }
  }
  return { ok: true, body }
}
