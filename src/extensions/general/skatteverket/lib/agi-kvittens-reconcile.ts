import type { SupabaseClient } from '@supabase/supabase-js'
import { createLogger } from '@/lib/logger'
import { formatRedovisningsperiod } from '@/lib/skatteverket/format'
import { companyRedovisare } from '@/lib/company/org-number'
import { completeTaxDeadline } from '@/lib/deadlines/complete-tax-deadline'
import { agiReportingPeriod, formatAgiPeriodDashed } from '@/lib/deadlines/agi-reporting-period'
import { addMonthsIso, previousMonthEndIso } from '@/lib/dates/iso'
import { isSalaryExtraRunsEnabled } from '@/lib/env/salary-extra-runs-switch'
import { isSandboxCompanyOrThrow } from '@/lib/sandbox/guard'
import { agiGetKvittenser } from './agi-client'
import { isApigwClientRefusal } from './api-client'
import { auditUserIdFor } from './audit'
import { skatteverketConnectorMode } from './connector-mode'
import { resolveUserReadAuth } from './resolve-auth'
import { sendKvittensNotification } from './kvittens-notification'
import { recordAgiKvittenser } from './agi-kvittens-history'
import { agiInlamningKey } from './agi-submission-status'
import { agiUploadKey } from './agi-upload-claim'
import type { SkatteverketAGIKvittens } from '../types'

/**
 * Shared per-declaration kvittens reconciliation.
 *
 * The user signs the AGI in Skatteverket's Mina Sidor; the resulting kvittens
 * (uuidKvittens + signeradTid) is the canonical filing receipt. This module
 * turns a `pending_signature` agi_declarations row into `submitted` once that
 * kvittens exists: it is called from the nightly kvittens cron and from the
 * post-connect refresh (right after a fresh BankID consent, the one moment a
 * personal token is guaranteed alive).
 *
 * Auth errors (SkatteverketAuthError) propagate to the caller on purpose: the
 * cron maps them to per-run statuses and side effects (needs_reconsent
 * flagging, grant revocation) that differ from the post-connect path.
 *
 * One refusal is NOT about the connection and therefore comes back as an
 * outcome instead: `gateway_refused`, Skatteverket's gateway rejecting the
 * APIGW client itself (#973, #2226). It is decided before any bearer is read,
 * so it is identical for every company and every credential: callers stop
 * asking for the rest of their run instead of collecting the same answer once
 * per declaration.
 *
 * The promotion itself (claim + side effects) is `promoteAgiDeclaration`,
 * shared with the interactive "Hämta kvittens" check so that whichever path
 * observes the kvittens first runs the side effects, exactly once.
 *
 * Logging goes through the structured logger (redaction + level filtering);
 * the cron tests observe it via a logger mock.
 */

const log = createLogger('agi-kvittens-reconcile')

export interface PendingAgiDeclaration {
  id: string
  company_id: string
  salary_run_id: string | null
  period_year: number
  period_month: number
}

export type AgiReconcileOutcome =
  | { status: 'signed'; kvittensnummer: string }
  | { status: 'still_pending' }
  /** Another run (cron vs post-connect) promoted the row first; no side effects ran. */
  | { status: 'already_claimed' }
  | { status: 'no_token' }
  | { status: 'expired_token'; error: string }
  | { status: 'no_company_settings' }
  /** A sandbox company: Skatteverket was not asked. */
  | { status: 'sandbox' }
  /**
   * Skatteverket's gateway refused the APIGW client, see above. `route` is the
   * client that was (or would have been) refused; `asked` is false when the
   * caller already knew and the call was not made.
   */
  | { status: 'gateway_refused'; route: SkvGatewayRoute; asked: boolean }
  /**
   * `error` is for the person who asked: for a read Skatteverket refused it is
   * Skatteverket's own message or body, which for an enskild firma can carry
   * the arbetsgivare's personnummer, so a log takes `httpStatus` (set when
   * the error is that refusal) and not the text.
   */
  | { status: 'error'; error: string; httpStatus?: number }

/**
 * Which APIGW client a read goes out with: this installation's own, or the
 * connector broker's (connector mode, or a company on the connector canary).
 * A refusal says something about one client only, so callers key what they
 * know by this. Same rule as skvRequestWithAuth: system credentials are never
 * brokered, so only a user-token read can take the connector route.
 */
export type SkvGatewayRoute = 'direct' | 'connector'

export type AgiPromotionOutcome = Extract<
  AgiReconcileOutcome,
  { status: 'signed' | 'already_claimed' | 'error' }
>

/**
 * A kvittens signed longer ago than this is recorded silently. The email
 * exists because signing happens at Skatteverket after the user has left our
 * tab, so it is the only confirmation they get; weeks later it is not a
 * confirmation any more, it is an unexplained "har signerats" about a filing
 * they finished long ago (the declarations stranded since June by #2226 would
 * each produce one on the first reconnect after the gateway opens up).
 */
const KVITTENS_NOTIFICATION_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000

/** A kvittens' signeradTid in epoch ms, or null when absent or unparseable. */
function signedAtMs(kvittens: SkatteverketAGIKvittens): number | null {
  if (!kvittens.signeradTid) return null
  const ms = Date.parse(kvittens.signeradTid)
  return Number.isNaN(ms) ? null : ms
}

/**
 * The newest kvittens in a period's list: the latest signeradTid, or the
 * first listed when none carries one. The list holds every filing of the
 * redovisningsperiod (the original's and each correction's); nothing here
 * relies on the order Skatteverket returns it in.
 */
export function newestAgiKvittens(
  kvittenser: readonly SkatteverketAGIKvittens[] | null | undefined,
): SkatteverketAGIKvittens | null {
  let newest: SkatteverketAGIKvittens | null = null
  let newestMs: number | null = null
  for (const kvittens of kvittenser ?? []) {
    if (!kvittens?.uuidKvittens) continue
    const ms = signedAtMs(kvittens)
    if (newest === null || (ms !== null && (newestMs === null || ms > newestMs))) {
      newest = kvittens
      newestMs = ms
    }
  }
  return newest
}

export type DeclarationKvittensResult =
  | { ok: true; kvittens: SkatteverketAGIKvittens | null }
  | { ok: false; error: string }

/**
 * The kvittens the period's declaration may be promoted on, or null while its
 * own filing has none yet.
 *
 * A correction is a complete replacement declaration for the same
 * redovisningsperiod (same specifikationsnummer per IU) and gets its own
 * kvittens, but the list Skatteverket returns also holds the earlier
 * filing's. The candidate is the newest kvittens. When another run of the
 * same payroll month is already filed (the run the declaration's run
 * corrects: its agi_submitted_at is stamped from its own kvittens'
 * signeradTid), the candidate must be signed after that filing; otherwise the
 * list holds only earlier receipts, the correction is not signed yet, and
 * promoting it would show it as filed with the original's kvittens. A month
 * without another filing takes the newest kvittens, as it always has.
 */
export async function declarationKvittens(
  supabase: SupabaseClient,
  companyId: string,
  salaryRunId: string | null,
  kvittenser: readonly SkatteverketAGIKvittens[] | null | undefined,
): Promise<DeclarationKvittensResult> {
  const newest = newestAgiKvittens(kvittenser)
  if (!newest || !salaryRunId) return { ok: true, kvittens: newest }

  const { data: run, error: runError } = await supabase
    .from('salary_runs')
    .select('period_year, period_month, payment_date')
    .eq('id', salaryRunId)
    .eq('company_id', companyId)
    .maybeSingle()
  if (runError) return { ok: false, error: `Kunde inte läsa lönekörningen: ${runError.message}` }
  if (!run) return { ok: true, kvittens: newest }

  // A company with several runs in one month files the payout month's runs
  // together: an earlier filing of the month may be a run of another period
  // paid out in it, and the run holding the row may itself be one the
  // earlier filing covered (whichever run generates last holds it), so the
  // whole payout month is read, the holder included.
  const payout = agiReportingPeriod(run as { period_year: number; period_month: number; payment_date?: string | null })
  const monthStart = `${formatAgiPeriodDashed(payout)}-01`
  const { data: filedRuns, error: filedError } = isSalaryExtraRunsEnabled(companyId)
    ? await supabase
        .from('salary_runs')
        .select('agi_submitted_at')
        .eq('company_id', companyId)
        .gte('payment_date', monthStart)
        .lte('payment_date', previousMonthEndIso(addMonthsIso(monthStart, 1)))
        .not('agi_submitted_at', 'is', null)
    : await supabase
        .from('salary_runs')
        .select('agi_submitted_at')
        .eq('company_id', companyId)
        .eq('period_year', run.period_year)
        .eq('period_month', run.period_month)
        .neq('id', salaryRunId)
        .not('agi_submitted_at', 'is', null)
  if (filedError) return { ok: false, error: `Kunde inte läsa månadens tidigare inlämningar: ${filedError.message}` }

  let earlierFiling: number | null = null
  for (const row of (filedRuns ?? []) as Array<{ agi_submitted_at: string | null }>) {
    const ms = row.agi_submitted_at ? Date.parse(row.agi_submitted_at) : NaN
    if (!Number.isNaN(ms) && (earlierFiling === null || ms > earlierFiling)) earlierFiling = ms
  }
  if (earlierFiling === null) return { ok: true, kvittens: newest }

  const signed = signedAtMs(newest)
  return { ok: true, kvittens: signed !== null && signed > earlierFiling ? newest : null }
}

export async function reconcileAgiDeclaration(
  supabase: SupabaseClient,
  decl: PendingAgiDeclaration,
  opts: {
    reconciledBy: 'cron' | 'post-connect'
    userId?: string
    /** Routes the caller has already seen refused in this run: not asked again. */
    refusedRoutes?: ReadonlySet<SkvGatewayRoute>
  },
): Promise<AgiReconcileOutcome> {
  const companyId = decl.company_id
  const period = formatRedovisningsperiod('monthly', decl.period_year, decl.period_month)

  // Always a member's own token, never Accounted's ombud credentials: the
  // AGI hantera API needs "Registreringsombud arbetsgivardeklaration", a
  // role Accounted does not ask for yet. The lasombud grant covers
  // Skattekonto only (see resolveUserReadAuth).
  const resolved = await resolveUserReadAuth(supabase, companyId, { userId: opts.userId })
  if (!resolved.ok) {
    if (resolved.reason === 'needs_reconsent') {
      // A connection flagged needs_reconsent cannot heal on its own
      // (SKV's per-flow refresh tokens live 65 minutes): skip quietly
      // instead of failing the same declaration every run.
      return { status: 'expired_token', error: 'needs_reconsent' }
    }
    return { status: 'no_token' }
  }

  const arbetsgivare = await companyRedovisare(supabase, companyId)
  if (!arbetsgivare) {
    return { status: 'no_company_settings' }
  }

  // Decided here, from the credential that was actually resolved, so the
  // caller's breaker can never disagree with the request about the route.
  const route: SkvGatewayRoute =
    resolved.auth.mode === 'user' && skatteverketConnectorMode(companyId) ? 'connector' : 'direct'
  if (opts.refusedRoutes?.has(route)) {
    return { status: 'gateway_refused', route, asked: false }
  }

  if (await isSandboxCompanyOrThrow(supabase, companyId)) return { status: 'sandbox' }

  let kvittRes: Awaited<ReturnType<typeof agiGetKvittenser>>
  try {
    kvittRes = await agiGetKvittenser(resolved.auth, arbetsgivare, period, {
      companyId,
      userId: opts.userId ?? auditUserIdFor(resolved.auth),
    })
  } catch (err) {
    if (isApigwClientRefusal(err)) return { status: 'gateway_refused', route, asked: true }
    throw err
  }
  if (!kvittRes.ok) {
    return { status: 'error', error: kvittRes.error, httpStatus: kvittRes.status }
  }

  // Every receipt Skatteverket lists for the period is kept before the
  // declaration moves on (agi-kvittens-history.ts). A failed write leaves the
  // declaration pending, so the next run records and promotes it together.
  const recorded = await recordAgiKvittenser(
    supabase,
    companyId,
    { year: decl.period_year, month: decl.period_month },
    kvittRes.data.kvittenser,
    opts.reconciledBy,
  )
  if (!recorded.ok) {
    return { status: 'error', error: `Kunde inte spara kvittensen: ${recorded.error}` }
  }

  // The declaration's own receipt, never an earlier filing's of the month.
  const own = await declarationKvittens(supabase, companyId, decl.salary_run_id, kvittRes.data.kvittenser)
  if (!own.ok) {
    return { status: 'error', error: own.error }
  }
  const kvittens = own.kvittens
  if (!kvittens) {
    return { status: 'still_pending' }
  }

  return promoteAgiDeclaration(supabase, decl, kvittens, {
    reconciledBy: opts.reconciledBy,
    submittedBy: resolved.tokenUserId,
    notifyUserId: resolved.tokenUserId,
  })
}

/**
 * Promote a `pending_signature` declaration to `submitted` from an observed
 * kvittens, and run the filing side effects (salary run stamp, cache cleanup,
 * deadline confirmation, notification) exactly once.
 *
 * `notifyUserId` null skips the email: the interactive check runs while the
 * user is looking at the panel, which shows the receipt itself.
 */
/**
 * The runs a filed declaration is the filing of: its holder, and every run a
 * month summed over several runs lists (agi_declarations.salary_run_ids).
 */
export function filedRunIds(holder: string | null, covered: readonly string[] | null | undefined): string[] {
  return [...new Set([...(holder ? [holder] : []), ...(covered ?? [])])]
}

export async function promoteAgiDeclaration(
  supabase: SupabaseClient,
  decl: PendingAgiDeclaration,
  kvittens: SkatteverketAGIKvittens,
  opts: {
    reconciledBy: 'cron' | 'post-connect' | 'interactive'
    submittedBy: string | null
    notifyUserId: string | null
    /**
     * Statuses the claim may promote from. Background runs only ever revisit
     * `pending_signature`. The interactive check also accepts a declaration
     * that never went through our signing link (XML filed by hand at
     * Skatteverket), as it always has; a row that already carries a receipt
     * (`submitted` / `accepted`) is never claimed again.
     */
    fromStatuses?: readonly string[]
  },
): Promise<AgiPromotionOutcome> {
  const companyId = decl.company_id
  const declarationId = decl.id
  const period = formatRedovisningsperiod('monthly', decl.period_year, decl.period_month)
  const kvittensnummer = kvittens.uuidKvittens
  if (!kvittensnummer) {
    return { status: 'error', error: 'Kvittensen saknar kvittensnummer.' }
  }

  // The presence of uuidKvittens confirms SKV signed and accepted
  // the AGI. signeradTid is the precise signing moment; if SKV omits
  // it we fall back to reconciliation time + warn so the discrepancy
  // is investigable. Leaving NULL would hide that the filing occurred
  // at all, which itself misstates behandlingshistorik (BFNAR 2013:2
  // kap 8 / BFL 5 kap 6§). The fallback only applies on this code
  // path because we're inside the kvittens-found branch above.
  // The fallback is an upper bound (reconciliation ran after signing)
  // recorded to keep behandlingshistorik complete; response_data.signeradTid
  // stays null and submittedAtEstimated=true marks the estimate so it is
  // never mistaken for the legal filing time.
  const submittedAt = kvittens.signeradTid || new Date().toISOString()
  if (!kvittens.signeradTid) {
    log.warn('kvittens missing signeradTid; using reconciliation time', {
      declarationId, companyId, period,
    })
  }

  // submitted_by records the TECHNICAL submitter: the token-owning
  // auth.users row, i.e. the human who connected via BankID. The LEGAL
  // signatory is response_data.signeradAv from the kvittens (a
  // personnummer), which the token user_id does NOT necessarily match
  // (e.g. if the connected user is a bookkeeper but the
  // deklarationsombud signed). signeradAv is the authoritative
  // reference for the audit trail (BFL 5 kap 6§, BFNAR 2013:2 kap 8);
  // we preserve the full kvittens in response_data so it records the
  // actual BankID signer regardless of who triggered the reconciliation.
  // Compare-and-set claim: the cron, a post-connect refresh and the panel's
  // interactive check can race on the same declaration, and the side effects below (salary_runs
  // stamp, cache cleanup, deadline confirmation, notification) must run
  // exactly once. Zero updated rows means another run won the claim; a
  // failed update must not fall through to those side effects either.
  const { data: claimed, error: claimError } = await supabase
    .from('agi_declarations')
    .update({
      status: 'submitted',
      kvittensnummer,
      submitted_at: submittedAt,
      submitted_by: opts.submittedBy,
      response_data: {
        signeradAv: kvittens.signeradAv ?? null,
        signeradTid: kvittens.signeradTid ?? null,
        submittedAtEstimated: !kvittens.signeradTid,
        uuidKvittens: kvittensnummer,
        arbetsgivare: kvittens.arbetsgivare ?? null,
        period: kvittens.period ?? null,
        underlag: kvittens.underlag ?? null,
        reconciledBy: opts.reconciledBy,
      },
    })
    .eq('id', declarationId)
    .eq('company_id', companyId)
    .in('status', [...(opts.fromStatuses ?? ['pending_signature'])])
    // salary_run_ids only where a declaration can have it (several runs in
    // one month), so the claim reads the same columns as before elsewhere.
    .select(isSalaryExtraRunsEnabled(companyId) ? 'id, salary_run_ids' : 'id')

  if (claimError) {
    return { status: 'error', error: `Kunde inte uppdatera deklarationen: ${claimError.message}` }
  }
  if (!claimed || claimed.length === 0) {
    return { status: 'already_claimed' }
  }

  // A month summed over several runs (salary_run_ids) is filed for every
  // run it covers, not only the one holding the row.
  const coveredRunIds = filedRunIds(decl.salary_run_id, (claimed[0] as { salary_run_ids?: string[] | null }).salary_run_ids)
  if (coveredRunIds.length > 0) {
    const stamp = supabase.from('salary_runs').update({ agi_submitted_at: submittedAt })
    const { error: runError } = await (coveredRunIds.length > 1
      ? stamp.in('id', coveredRunIds).eq('company_id', companyId)
      : stamp.eq('id', coveredRunIds[0]).eq('company_id', companyId))
    if (runError) {
      // The declaration is already promoted and cannot be unwound here, and
      // no run revisits a submitted declaration, so the stamp stays missing
      // until someone sets it: an error, so it reaches error tracking
      // (BFNAR 2013:2 kap 8 behandlingshistorik, accounted#115). The
      // remaining steps still run.
      log.error('salary_runs agi_submitted_at stamp failed after claim', {
        declarationId, companyId, period,
        message: runError.message,
      })
    }
  }

  // Clear the locally-cached submission state so the panel doesn't
  // pop a stale "awaiting signature" view if the user revisits, and the
  // tracked inlämning (agiInlamningKey) with any upload that got no answer
  // (agiUploadKey): the draft is signed now, so a correction's underlag has
  // none of ours to take out of Eget utrymme first.
  // No declaration-id guard is needed here: the cache key is
  // deliberately period-scoped and agi_declarations is UNIQUE per
  // company+period, so no two declarations share a key and there is
  // no cross-declaration race to guard.
  await supabase
    .from('extension_data')
    .delete()
    .eq('company_id', companyId)
    .eq('extension_id', 'skatteverket')
    .in('key', [`agi_submission_${period}`, agiInlamningKey(period), agiUploadKey(period)])

  // The declaration is already flipped to submitted above, and reconciliation
  // only revisits pending_signature rows: from here on everything is
  // best-effort. Each step gets its own try/catch so a failure is logged
  // as a warning without masking the successful filing or skipping the
  // remaining confirmation steps.

  // The kvittens is the canonical filing receipt: confirm the period's
  // arbetsgivardeklaration deadline (terminal state).
  try {
    await completeTaxDeadline(
      supabase,
      companyId,
      ['arbetsgivardeklaration'],
      `${decl.period_year}-${String(decl.period_month).padStart(2, '0')}`,
      'confirmed'
    )
  } catch (deadlineErr) {
    // Never retried (the declaration is submitted now): an error.
    log.error('completeTaxDeadline failed after successful filing', {
      declarationId, companyId, period,
      message: deadlineErr instanceof Error ? deadlineErr.message : 'Unknown error',
    })
  }

  // Tell the user: signing happened at Skatteverket, often long after
  // they closed our tab, so this is the only confirmation they get. A kvittens
  // observed long after the signing is recorded without the email (see
  // KVITTENS_NOTIFICATION_MAX_AGE_MS); an unknown signing time still notifies.
  const signedAtMs = kvittens.signeradTid ? Date.parse(kvittens.signeradTid) : NaN
  const staleKvittens =
    !Number.isNaN(signedAtMs) && Date.now() - signedAtMs > KVITTENS_NOTIFICATION_MAX_AGE_MS
  if (staleKvittens) {
    log.info('kvittens observed long after signing; recorded without notification', {
      declarationId, companyId, period,
    })
  }
  if (opts.notifyUserId && !staleKvittens) {
    try {
      await sendKvittensNotification(supabase, {
        companyId,
        userId: opts.notifyUserId,
        kind: 'agi',
        period,
        kvittensnummer,
        referenceId: declarationId,
      })
    } catch (notifyErr) {
      log.warn('sendKvittensNotification failed after successful filing', {
        declarationId, companyId, period,
        message: notifyErr instanceof Error ? notifyErr.message : 'Unknown error',
      })
    }
  }

  return { status: 'signed', kvittensnummer }
}
