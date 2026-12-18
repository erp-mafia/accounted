import { createServiceRoleClient } from '@/lib/supabase/service-client'
import { NextResponse } from 'next/server'
import { withCronContext } from '@/lib/api/with-cron-context'
import { skvRequestWithAuth, SkatteverketAuthError } from '@/extensions/general/skatteverket/lib/api-client'
import { auditUserIdFor } from '@/extensions/general/skatteverket/lib/audit'
import { markNeedsReconsent, RECONSENT_ERROR_CODES } from '@/extensions/general/skatteverket/lib/token-store'
import { sendKvittensNotification } from '@/extensions/general/skatteverket/lib/kvittens-notification'
import { resolveReadAuth } from '@/extensions/general/skatteverket/lib/resolve-auth'
import { cronRunRaisesErrors } from '@/extensions/general/skatteverket/lib/cron-error-slot'
import { recordGrantRefusal } from '@/extensions/general/skatteverket/lib/grant-probe'
import { recordVatFilingConfirmed } from '@/lib/vat/filing-record-store'
import { hasCapability } from '@/lib/entitlements/has-capability'
import { CAPABILITY } from '@/lib/entitlements/keys'
import { readVatFilings, vatFilingAfterLock, vatLockOf, type VatFiling } from '@/lib/skatteverket/inlamnat'
import { vatDraftPastRetention } from '@/lib/skatteverket/vat-draft-retention'
import { formatPeriodLabel } from '@/lib/reports/period-dates'
import type { VatPeriodType } from '@/types'
import { getErrorMessage as getUserErrorMessage } from '@/lib/errors/get-error-message'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { isSkatteverketEnabled } from '@/lib/skatteverket/enabled'
import { createLogger } from '@/lib/logger'
import { companyRedovisare } from '@/lib/company/org-number'
import { sameOrgNumber } from '@/lib/invariants/org-number'

// Room for a row started at the end of TIME_BUDGET_MS (below).
export const maxDuration = 180

// The structured logger, not console: third-party error strings pass its
// redaction, and log.error is the level that reaches error tracking
// (accounted#115).
const log = createLogger('vat-kvittenser-cron')

/**
 * GET /api/extensions/skatteverket/vat/kvittenser/cron
 *
 * VAT filing reconciliation, mirroring the AGI kvittens cron. A locked VAT
 * draft (`submission_{period}` extension_data row with status
 * 'draft_locked') means the user was handed a BankID signing link at
 * Skatteverket. If they sign and never come back to the panel, nothing on
 * our side records that the declaration was filed: the submission state
 * stays "awaiting signature", the moms deadline stays open, and the user
 * gets no confirmation. This cron polls /inlamnat for those periods and,
 * when Skatteverket has a filing made after the lock, flips the stored state
 * to 'signed' with its kvittensnummer and filing time, records the filing on
 * the period's moms deadline, and emails the confirmation.
 *
 * Only a filing after the lock counts (vatFilingAfterLock,
 * lib/skatteverket/inlamnat.ts): /inlamnat lists every filing of the period,
 * so a correction locked over a filed period meets the earlier filing on
 * every read until someone signs it, and was taken for signed by it.
 *
 * Skatteverket deletes a draft nobody signs or works on within 30 days
 * (Tjänstebeskrivning 2.2). A lock older than that, still unsigned, is asked
 * about at GET /utkast; on Skatteverket's 404 the state becomes
 * 'draft_expired': the Moms page stops offering its dead signing link and
 * says to send the declaration again, and this cron stops polling it.
 *
 * Per-row errors are logged and skipped: one expired token must not block
 * other companies' reconciliation.
 */
export const GET = withCronContext('cron.skatteverket_vat_kvittenser', async () => {
  if (!isSkatteverketEnabled()) {
    return NextResponse.json({ message: 'Skatteverket extension disabled', processed: 0 })
  }

  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL
  const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!supabaseUrl || !supabaseServiceKey) {
    return NextResponse.json({ error: 'Missing Supabase configuration' }, { status: 500 })
  }

  const supabase = createServiceRoleClient(supabaseUrl, supabaseServiceKey)

  // AGI submission state uses the distinct `agi_submission_` prefix, so the
  // `submission_` filter below cannot match AGI rows. Every row is read: the
  // status lives inside the stored JSON, so a window over all of them (it was
  // the oldest 200) fills up with signed and saved states, which are kept for
  // good, and a newly locked draft would never be looked at. The status
  // cannot be asked for in the query either: every writer stores the state
  // as JSON text inside the jsonb column (a jsonb string, not an object), so
  // `value->>status` is null for all of them.
  let rows: Array<{ id: string; company_id: string; key: string; value: unknown; updated_at: string | null }>
  try {
    rows = await fetchAllRows(({ from, to }) =>
      supabase
        .from('extension_data')
        .select('id, company_id, key, value, updated_at')
        .eq('extension_id', 'skatteverket')
        .like('key', 'submission\\_%')
        .order('id', { ascending: true })
        .range(from, to),
    )
  } catch (rowsError) {
    log.error('Failed to fetch submission states', {
      message: rowsError instanceof Error ? rowsError.message : String(rowsError),
    })
    return NextResponse.json({ error: 'Failed to fetch submission states' }, { status: 500 })
  }

  interface SubmissionState {
    status?: string
    redovisare?: string
    redovisningsperiod?: string
    periodType?: VatPeriodType
    year?: number
    period?: number
    signeringsLank?: string
    updatedAt?: string
  }

  const locked = rows.flatMap((row) => {
    try {
      const state: SubmissionState =
        typeof row.value === 'string' ? JSON.parse(row.value) : (row.value as SubmissionState)
      if (state?.status !== 'draft_locked' || !state.redovisare || !state.redovisningsperiod) {
        return []
      }
      return [{ id: row.id, companyId: row.company_id as string, key: row.key as string, state, readAt: row.updated_at ?? null }]
    } catch (parseError) {
      // One unreadable state skips that row, not the run.
      log.error('Unreadable submission state skipped', {
        id: row.id,
        companyId: row.company_id,
        message: parseError instanceof Error ? parseError.message : String(parseError),
      })
      return []
    }
  })

  if (locked.length === 0) {
    return NextResponse.json({ message: 'No locked drafts', processed: 0 })
  }

  // The run starts at a random point in id order and wraps round to the
  // start. It took the rows oldest updated_at first until the budget ran
  // out, and a declaration still waiting for its signature is never written,
  // so the same head was asked about on every run and a row behind it waited
  // until the head was signed. Ids are random (uuid), so every locked draft
  // has the same chance in every run, with nothing to store. The rows come in
  // id order (the query orders by id).
  const pivot = crypto.randomUUID()
  const start = locked.findIndex((item) => item.id > pivot)
  const ordered = start > 0 ? [...locked.slice(start), ...locked.slice(0, start)] : locked

  const startTime = Date.now()
  // The slowest row is a token refresh (10 s before it is given up), a second
  // look at the stored token after a refresh race (1 s), two Skatteverket
  // calls (/utkast for a lock past the 30 days, then /inlamnat: 35 s each,
  // Skatteverket's 30 s maximum response time and the way back,
  // MOMSDEKLARATION_TIMEOUT_MS), the writes and a mail: about 90 s, so a row
  // started at 60 s still ends inside the route's 180 s. Later, it could be
  // cut off between the state write and the mail.
  const TIME_BUDGET_MS = 60_000
  // The cron's schedule (vercel.json): every two hours, at half past.
  const CRON_INTERVAL_MS = 2 * 60 * 60 * 1000

  type Result = {
    companyId: string
    period: string
    status: 'signed' | 'still_pending' | 'draft_deleted' | 'state_changed' | 'no_token' | 'expired_token' | 'error'
    error?: string
  }
  const results: Result[] = []
  // Failures that were only ever returned in the response body, which nobody
  // reads: counted here and reported once after the loop, not per row per run.
  const unchecked = {
    /** Skatteverket answered the read with a failure, by HTTP status. */
    skatteverketErrors: {} as Record<string, number>,
    /** The system credential was refused for the company (OMBUD_GRANT_MISSING). */
    grantRefused: 0,
    /** Any other auth failure, by code. */
    authErrors: {} as Record<string, number>,
    /** Failures thrown on the way (network, timeout), by error name. */
    thrown: {} as Record<string, number>,
    companyIds: new Set<string>(),
  }
  const tally = (counts: Record<string, number>, key: string, companyId: string) => {
    counts[key] = (counts[key] ?? 0) + 1
    unchecked.companyIds.add(companyId)
  }
  // Auth outcomes that are a state of the connection, not a failure: the
  // user revoked the token at Skatteverket, or the row was being replaced by
  // a refresh in another job when it was read (the next run reads it whole).
  const QUIET_AUTH_CODES = new Set(['TOKEN_REVOKED', 'NOT_CONNECTED'])

  for (const item of ordered) {
    if (Date.now() - startTime > TIME_BUDGET_MS) {
      log.info('time budget reached', { rows: results.length })
      break
    }

    const { companyId, key, state, readAt } = item
    const period = state.redovisningsperiod as string

    if (!(await hasCapability(supabase, companyId, CAPABILITY.skatteverket))) {
      continue
    }

    try {
      // The company's own number, never the stored state's: extension_data
      // is writable by the company's members, and on Accounted's certificate
      // the number alone picks whose filing Skatteverket answers. A lock taken
      // for another number (changed since, or edited) is not checked.
      const redovisare = await companyRedovisare(supabase, companyId)
      if (!redovisare || !sameOrgNumber(redovisare, state.redovisare)) {
        log.warn('locked draft names another redovisare than the company; not checked', { companyId, key })
        results.push({ companyId, period, status: 'error', error: 'redovisare_mismatch' })
        continue
      }

      // Prefers system credentials (verified moms_ombud grant), falls back
      // to the company's user token: post-signing checks are exactly where
      // the 65-minute personal session is usually already dead.
      const resolved = await resolveReadAuth(supabase, companyId, { requires: 'moms_ombud' })
      if (!resolved.ok) {
        if (resolved.reason === 'needs_reconsent') {
          results.push({ companyId, period, status: 'expired_token', error: 'needs_reconsent' })
        } else {
          results.push({ companyId, period, status: 'no_token' })
        }
        continue
      }

      // Skatteverket deletes a draft nobody signs or works on within 30 days,
      // and takes one out of Eget utrymme when it is signed (Tjänstebeskrivning
      // 2.2). A lock past the 30 days is asked about at GET /utkast first: a
      // 404 there means signed or deleted, and /inlamnat, read after it, says
      // which. Read the other way round, a signature made between the two
      // reads looked like a deletion. While the draft is there the lock stays,
      // link and all: sending again would meet "Utkastet är låst" (409).
      const lock = vatLockOf(state)
      let draftGone = false
      if (vatDraftPastRetention(lock?.lockedAt ?? readAt)) {
        const draft = await skvRequestWithAuth(
          resolved.auth,
          'GET',
          `/utkast/${redovisare}/${period}`,
          {
            endpoint: 'declaration/draft/read',
            companyId,
            userId: auditUserIdFor(resolved.auth),
            agRegistreradId: redovisare,
            redovisningsperiod: period,
            okStatuses: [404],
          }
        )
        if (draft.status === 404) {
          draftGone = true
        } else if (!draft.ok) {
          tally(unchecked.skatteverketErrors, String(draft.status), companyId)
          results.push({ companyId, period, status: 'error', error: `utkast ${draft.status}` })
          continue
        }
      }

      const response = await skvRequestWithAuth(
        resolved.auth,
        'GET',
        `/inlamnat/${redovisare}/${period}`,
        {
          endpoint: 'inlamnat',
          companyId,
          // Nobody asked: the token owner on a personal token, null on
          // system credentials. Never a stand-in user.
          userId: auditUserIdFor(resolved.auth),
          agRegistreradId: redovisare,
          redovisningsperiod: period,
          okStatuses: [404],
        }
      )

      // Every filing of the period (404: none); only one made after the lock
      // is this declaration's signature. Anything earlier (the filing a
      // correction corrects) leaves the declaration waiting for its signature.
      let filed: VatFiling | null = null
      if (response.status !== 404) {
        if (!response.ok) {
          const text = await response.text().catch(() => '')
          tally(unchecked.skatteverketErrors, String(response.status), companyId)
          results.push({ companyId, period, status: 'error', error: `${response.status}: ${text}` })
          continue
        }
        filed = lock ? vatFilingAfterLock(readVatFilings(await response.json()), lock) : null
      }
      if (!filed && draftGone) {
        // Gone unsigned: the signing link leads nowhere. The state keeps the
        // lock's facts without the link, and this cron reads only locked
        // states, so it is not asked about again; the Moms page says to send
        // the declaration again (lib/submission-state.ts, expiredLockOf).
        const nowIso = new Date().toISOString()
        const { signeringsLank: _deadLink, ...unsigned } = state
        const retired = await writeStateIfUnchanged(supabase, companyId, key, readAt, {
          ...unsigned,
          status: 'draft_expired',
          expiredAt: nowIso,
          updatedAt: nowIso,
        })
        if (retired.error) {
          log.error('Failed to persist expired state', {
            companyId,
            period,
            message: retired.error.message,
            code: retired.error.code,
          })
          results.push({
            companyId,
            period,
            status: 'error',
            error: `Failed to persist expired state: ${getUserErrorMessage(retired.error)}`,
          })
        } else {
          results.push({ companyId, period, status: retired.written ? 'draft_deleted' : 'state_changed' })
        }
        continue
      }
      if (!filed) {
        results.push({ companyId, period, status: 'still_pending' })
        continue
      }

      // Flip the stored state so the panel shows "inlämnad" instead of a
      // stale "awaiting signature" view, with Skatteverket's kvittensnummer
      // and filing time. Keep the row (unlike AGI, the VAT panel reads it for
      // kvittens display on revisit). Written over the row as this run read
      // it only (writeStateIfUnchanged).
      const flip = await writeStateIfUnchanged(supabase, companyId, key, readAt, {
        ...state,
        status: 'signed',
        kvittensnummer: filed.kvittensnummer,
        filedAt: filed.filedAt,
        updatedAt: new Date().toISOString(),
      })

      if (!flip.error && !flip.written) {
        // Someone wrote the state after this run read it. Whoever did owns
        // it now (the panel's check records the filing itself): nothing is
        // completed or mailed from the old snapshot, and the next run reads
        // the row as it is.
        results.push({ companyId, period, status: 'state_changed' })
        continue
      }

      if (flip.error) {
        // The row is still draft_locked, so the next run retries it. Skip
        // the deadline completion and the notification: doing them now
        // would double-fire when the retry succeeds.
        log.error('Failed to persist signed state', {
          companyId,
          period,
          message: flip.error.message,
          code: flip.error.code,
        })
        results.push({
          companyId,
          period,
          status: 'error',
          error: `Failed to persist signed state: ${getUserErrorMessage(flip.error)}`,
        })
        continue
      }

      // Record the filing on the period's moms deadline. Only possible when
      // the state carries the picker params (written by the one-click chain;
      // states persisted by the older step-by-step routes lack them). One
      // path for every cadence: the store places a yearly period (year = the
      // year the räkenskapsår ends) from the company's fiscal-year settings.
      if (
        (state.periodType === 'monthly' ||
          state.periodType === 'quarterly' ||
          state.periodType === 'yearly') &&
        state.year &&
        state.period
      ) {
        // Creates the deadline row when the company has none for the
        // period (it predates the generator's window): a bare update would
        // leave no filing record and the VAT page would reopen the period.
        try {
          await recordVatFilingConfirmed(
            supabase,
            companyId,
            {
              periodType: state.periodType,
              year: Number(state.year),
              // A yearly period is always 1 in the key; the stored state's
              // period was never read for it, so it is not trusted now either.
              period: state.periodType === 'yearly' ? 1 : Number(state.period),
            },
            { reference: filed.kvittensnummer, filedAt: filed.filedAt },
          )
        } catch (recordError) {
          log.error('Failed to record filing on the moms deadline', {
            companyId,
            period,
            message: recordError instanceof Error ? recordError.message : String(recordError),
          })
        }
      }

      if (resolved.tokenUserId) {
        await sendKvittensNotification(supabase, {
          companyId,
          userId: resolved.tokenUserId,
          kind: 'vat',
          period: readablePeriod(state) ?? period,
          redovisningsperiod: period,
          kvittensnummer: filed.kvittensnummer,
          filedAt: filed.filedAt,
          // One mail per filing: a signed correction is a filing of its own,
          // and the period's earlier mail must not swallow it.
          referenceId: filed.kvittensnummer
            ? `vat_${companyId}_${period}_${filed.kvittensnummer}`
            : `vat_${companyId}_${period}`,
        })
      }

      results.push({ companyId, period, status: 'signed' })
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Unknown error'

      if (err instanceof SkatteverketAuthError && err.code === 'OMBUD_GRANT_MISSING') {
        // System-mode read rejected: the ombudsregister decides whether the
        // grant is gone, and only then is the row downgraded so the next run
        // falls back to the user token (if any). Best-effort: a failure here
        // must not abort the remaining companies' rows.
        try {
          await recordGrantRefusal(companyId, 'moms_ombud')
        } catch (revokeErr) {
          log.warn('Failed to record the grant refusal', {
            companyId,
            period,
            message: revokeErr instanceof Error ? revokeErr.message : 'Unknown error',
          })
        }
        unchecked.grantRefused += 1
        unchecked.companyIds.add(companyId)
        results.push({ companyId, period, status: 'error', error: err.code })
        continue
      }

      if (
        err instanceof SkatteverketAuthError &&
        (RECONSENT_ERROR_CODES as readonly string[]).includes(err.code)
      ) {
        // Persist the health flag so the cron stops retrying this
        // connection. Best-effort: a failure here must not abort the
        // remaining companies' rows.
        try {
          // The verdict names the token it is about (a company can hold one
          // row per connected member), and the flag lands on that row only
          // while it is still that token: not on one another job stored.
          if (err.tokenRow) {
            await markNeedsReconsent(supabase, err.tokenRow.userId, companyId, err.code, err.tokenRow.version)
          }
        } catch (reconsentErr) {
          log.warn('Failed to persist reconsent flag', {
            companyId,
            period,
            message: reconsentErr instanceof Error ? reconsentErr.message : 'Unknown error',
          })
        }
        results.push({ companyId, period, status: 'expired_token', error: err.code })
        continue
      }
      if (err instanceof SkatteverketAuthError) {
        if (!QUIET_AUTH_CODES.has(err.code)) tally(unchecked.authErrors, err.code, companyId)
        results.push({ companyId, period, status: 'expired_token', error: err.code })
        continue
      }

      // Into the run's report (error level once per six hours), by name and
      // never by message; this line, with the message, is for whoever reads
      // the run's own log.
      log.warn('Reconciliation failed', { companyId, period, message })
      tally(unchecked.thrown, err instanceof Error ? err.name : 'unknown', companyId)
      results.push({ companyId, period, status: 'error', error: getUserErrorMessage(err) })
    }
  }

  const signed = results.filter((r) => r.status === 'signed').length
  const stillPending = results.filter((r) => r.status === 'still_pending').length
  const draftsDeleted = results.filter((r) => r.status === 'draft_deleted').length
  const expired = results.filter((r) => r.status === 'expired_token').length
  const errors = results.filter((r) => r.status === 'error').length
  const stateChanged = results.filter((r) => r.status === 'state_changed').length

  if (unchecked.companyIds.size > 0) {
    // At error level once per six hours, warn otherwise: a declaration
    // Skatteverket keeps refusing stays locked, and is in every run until
    // someone looks (cron-error-slot.ts). The counts are in the summary below
    // on every run. The kinds (HTTP statuses, codes, error names, never
    // Skatteverket's text) are in the message, which is what error tracking
    // groups by: a new kind opens a group of its own.
    const kinds = [
      ...Object.keys(unchecked.skatteverketErrors).map((status) => `http_${status}`),
      ...(unchecked.grantRefused > 0 ? ['OMBUD_GRANT_MISSING'] : []),
      ...Object.keys(unchecked.authErrors),
      ...Object.keys(unchecked.thrown),
    ].sort()
    const message = `vat kvittens: filings could not be checked at Skatteverket (kinds: ${kinds.join(', ')})`
    const context = {
      skatteverketErrors: unchecked.skatteverketErrors,
      grantRefused: unchecked.grantRefused,
      authErrors: unchecked.authErrors,
      thrown: unchecked.thrown,
      companyIds: [...unchecked.companyIds].slice(0, 20),
    }
    if (cronRunRaisesErrors(startTime, CRON_INTERVAL_MS)) log.error(message, context)
    else log.warn(message, context)
  }

  log.info('vat kvittens reconciliation run', {
    processed: results.length,
    signed,
    stillPending,
    draftsDeleted,
    stateChanged,
    expired,
    errors,
    skatteverketErrors: unchecked.skatteverketErrors,
    grantRefused: unchecked.grantRefused,
    authErrors: unchecked.authErrors,
    thrown: unchecked.thrown,
  })

  return NextResponse.json({
    processed: results.length,
    signed,
    stillPending,
    draftsDeleted,
    expired,
    errors,
    results,
  })
})

/**
 * Write a period's submission state over the row as this run read it, and
 * only that: compare-and-set on updated_at, which moves on every write. The
 * read is up to a run old, and a write without the guard put the old draft
 * back over whatever the user or the panel's own check had stored meanwhile
 * (a new lock with a new signing link, the signed state with its kvittens).
 * Not written and no error: someone wrote the row since. An error leaves the
 * row as it was, for the next run.
 */
async function writeStateIfUnchanged(
  supabase: ReturnType<typeof createServiceRoleClient>,
  companyId: string,
  key: string,
  readAt: string | null,
  state: Record<string, unknown>,
): Promise<{ written: boolean; error: { message: string; code?: string } | null }> {
  const update = supabase
    .from('extension_data')
    .update({ value: JSON.stringify(state) })
    .eq('company_id', companyId)
    .eq('extension_id', 'skatteverket')
    .eq('key', key)
  const { data, error } = await (readAt === null
    ? update.is('updated_at', null)
    : update.eq('updated_at', readAt)
  ).select('id')
  if (error) return { written: false, error }
  return { written: (data ?? []).length > 0, error: null }
}

/**
 * The period as the mail names it ("juni 2026", "kvartal 2 2026", "helår
 * 2026"), from the picker params the lock stored; null for a state stored
 * without them, which is named by its redovisningsperiod.
 */
function readablePeriod(state: { periodType?: VatPeriodType; year?: number; period?: number }): string | null {
  const { periodType, year, period } = state
  if (periodType !== 'monthly' && periodType !== 'quarterly' && periodType !== 'yearly') return null
  if (!Number.isInteger(year) || !Number.isInteger(period)) return null
  const label = formatPeriodLabel(periodType, Number(year), Number(period))
  return label.charAt(0).toLowerCase() + label.slice(1)
}
