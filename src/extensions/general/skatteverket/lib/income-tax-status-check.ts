import { randomUUID } from 'node:crypto'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createLogger } from '@/lib/logger'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { isMissingTableError } from '@/lib/bookkeeping/business-event-link'
import { hasCapability } from '@/lib/entitlements/has-capability'
import { CAPABILITY } from '@/lib/entitlements/keys'
import { companyRedovisare } from '@/lib/company/org-number'
import { createExtensionContext } from '@/lib/extensions/context-factory'
import { fiscalYearLabelOf } from '@/lib/bokslut/arsredovisning/flow/filing'
import { incomeTaxApiAvailable, incomeTaxApiEnvironment } from '@/lib/skatteverket/income-tax-api'
import { SkatteverketAuthError, skvUnreachable } from './api-client'
import { auditUserIdFor } from './audit'
import { getIncomeTaxStatuses, isIncomeTaxIdentity, statusForYear, type IncomeTaxStatusOutcome } from './income-tax-client'
import {
  incomeTaxStatusKey,
  readStoredIncomeTaxStatus,
  recordIncomeTaxStatus,
  savedUnderlagState,
  SKV_STATUS_FILED,
  type SentUnderlag,
  type StoredIncomeTaxStatus,
} from './income-tax-status'
import { MAY_BE_SAVED } from './income-tax-submissions'
import { sendKvittensNotification } from './kvittens-notification'
import { resolveUserReadAuth, type ResolvedReadAuth } from './resolve-auth'
import { markNeedsReconsent, RECONSENT_ERROR_CODES } from './token-store'

const log = createLogger('skatteverket-income-tax-status-check')

/**
 * The scheduled status check for income tax returns put in Skatteverket's
 * eget utrymme through the Inkomstdeklaration 2-4 API (lib/income-tax-client.ts).
 * The return is filed when someone signs it on Mina sidor, which Accounted
 * does not see, so this asks Skatteverket, for every räkenskapsår whose
 * newest underlag still waits for a signature, or may (isOpen):
 * "Initiativet till begäran kan även ske genom schemaläggning" (Allmänna
 * villkor Inkomstdeklaration 2-4 avsnitt 5). An underlag counts when it was
 * saved and when the answer did not say (MAY_BE_SAVED): the person may have
 * found and signed it all the same. What Skatteverket answers is kept per year
 * and, on "Deklaration inlämnad", ticks off the year's deadline
 * (recordIncomeTaxStatus) and mails the person whose connection asked. The
 * test service lists returns that were never filed, so it mails nobody.
 *
 * It reads on a member's own BankID connection, as decided on 2026-12-14 (no
 * ombud role for this read). A connection lives about ten hours after its
 * BankID login, and Skatteverket loads the status once a night
 * (Tjänstebeskrivning v1.04 avsnitt 4.4), so a year is often seen as filed
 * only on a later day someone in the company connects: the check runs every
 * two hours to meet such a connection.
 */

/** How far back an underlag is still asked about. */
const WINDOW_DAYS = 400

/**
 * How long after it was sent an underlag is still asked about when a return
 * from the same day came in and the status cannot tell whether it was this one
 * (isOpen). Only a return dated later would tell, and none need ever come: the
 * year's return is in. The page keeps saying it is unclear, with the way to
 * look on Mina sidor and to read the status again.
 */
const UNCLEAR_DAYS = 30

const DAY_MS = 24 * 60 * 60 * 1000

export interface IncomeTaxStatusCheckResult {
  companyId: string
  fiscalPeriodId: string
  outcome: 'filed' | 'waiting' | 'no_connection' | 'error'
  detail?: string
}

interface AwaitingYear extends SentUnderlag {
  companyId: string
  fiscalPeriodId: string
  form: 'INK2' | 'INK3'
  raTom: string
}

interface SubmissionRow {
  id: string
  company_id: string
  fiscal_period_id: string
  form: string
  ra_tom: string
  outcome: string
  created_at: string
  /** One row at runtime; the client's types say a list. */
  fiscal_periods: { period_end: string } | Array<{ period_end: string }>
}

/**
 * The years with an underlag that was or may have been saved, the newest of
 * each year, grouped by company. One sent before the räkenskapsår was re-dated
 * is for a year the company no longer has (latestIncomeTaxSubmissions).
 */
async function awaitingYears(supabase: SupabaseClient, now: Date): Promise<Map<string, AwaitingYear[]>> {
  const since = new Date(now.getTime() - WINDOW_DAYS * DAY_MS).toISOString()
  let rows: SubmissionRow[]
  try {
    rows = await fetchAllRows<SubmissionRow>(({ from, to }) =>
      supabase
        .from('income_tax_return_submissions')
        .select('id, company_id, fiscal_period_id, form, ra_tom, outcome, created_at, fiscal_periods!inner(period_end)')
        .in('outcome', MAY_BE_SAVED)
        .eq('environment', incomeTaxApiEnvironment())
        .gte('created_at', since)
        .order('created_at', { ascending: false })
        .order('id', { ascending: true })
        .range(from, to),
    )
  } catch (err) {
    // Before migration 20261214123113 reaches the database there are no
    // uploads to ask about.
    if (isMissingTableError(err as { code?: string })) {
      log.warn('income_tax_return_submissions is not there yet: nothing to check')
      return new Map()
    }
    throw err
  }

  const byCompany = new Map<string, AwaitingYear[]>()
  const newest = new Map<string, AwaitingYear>()
  for (const row of rows) {
    if (row.form !== 'INK2' && row.form !== 'INK3') continue
    const period = Array.isArray(row.fiscal_periods) ? row.fiscal_periods[0] : row.fiscal_periods
    if (row.ra_tom !== period.period_end) continue
    const key = `${row.company_id}:${row.fiscal_period_id}`
    const later = newest.get(key)
    if (later) {
      later.earlierAt ??= row.created_at
      continue
    }
    const year: AwaitingYear = {
      companyId: row.company_id,
      fiscalPeriodId: row.fiscal_period_id,
      form: row.form,
      raTom: row.ra_tom,
      sentAt: row.created_at,
      saved: row.outcome === 'saved',
      earlierAt: null,
    }
    newest.set(key, year)
    byCompany.set(row.company_id, [...(byCompany.get(row.company_id) ?? []), year])
  }
  return byCompany
}

/** What Skatteverket last said about every year anyone asked about, by company and key, in one read. */
async function keptStatuses(supabase: SupabaseClient): Promise<Map<string, StoredIncomeTaxStatus | null>> {
  const rows = await fetchAllRows<{ id: string; company_id: string; key: string; value: unknown }>(({ from, to }) =>
    supabase
      .from('extension_data')
      .select('id, company_id, key, value')
      .eq('extension_id', 'skatteverket')
      .like('key', 'income\\_tax\\_status\\_%')
      .order('id', { ascending: true })
      .range(from, to),
  )
  return new Map(rows.map((row) => [`${row.company_id}:${row.key}`, readStoredIncomeTaxStatus(row.value)]))
}

/** What was last kept for the year; a state kept for another year end says nothing about it. */
function keptFor(kept: Map<string, StoredIncomeTaxStatus | null>, year: AwaitingYear): StoredIncomeTaxStatus | null {
  const state = kept.get(`${year.companyId}:${incomeTaxStatusKey(year.fiscalPeriodId)}`)
  return state && state.raTom === year.raTom ? state : null
}

/**
 * Whether Skatteverket is still asked about the year: its newest underlag
 * waits for a signature, or a return came in that may be another one
 * (savedUnderlagState's "unknown"). A signature on a later day tells them
 * apart, for UNCLEAR_DAYS after the underlag was sent: the return that came
 * in is from that day, and no later one need ever come. Without a day, or
 * once the tax is decided, nothing will.
 */
function isOpen(year: AwaitingYear, kept: StoredIncomeTaxStatus | null, now: Date): boolean {
  const state = savedUnderlagState(year, kept)
  if (state !== 'unknown') return state === 'waiting'
  if (kept?.current?.status !== SKV_STATUS_FILED || kept.current.statusDatum === null) return false
  return now.getTime() - Date.parse(year.sentAt) < UNCLEAR_DAYS * DAY_MS
}

/**
 * Whether Skatteverket has a return to mail about: one that came in since the
 * underlag was sent, or may have, and that the status did not show before. A
 * correction that waits for its signature gets none: the return Skatteverket
 * has is the one it corrects.
 */
function newlyFiled(year: AwaitingYear, before: StoredIncomeTaxStatus | null, now: StoredIncomeTaxStatus): boolean {
  if (now.current?.status !== SKV_STATUS_FILED || savedUnderlagState(year, now) === 'waiting') return false
  return before?.current?.status !== SKV_STATUS_FILED || before.current.statusDatum !== now.current.statusDatum
}

/**
 * The companies in id order from `pivot`, wrapping round to the start. They
 * came newest upload first until the time budget ran out, and a year waiting
 * for its signature stays in the list for months, so the same companies were
 * asked about on every run and one behind them never was. Ids are random
 * (uuid), so from a random pivot every company has the same chance in every
 * run, with nothing to store (as the VAT receipt cron).
 */
function companiesFrom(
  pivot: string,
  companies: Array<{ companyId: string; years: AwaitingYear[] }>,
): Array<{ companyId: string; years: AwaitingYear[] }> {
  const sorted = [...companies].sort((a, b) => (a.companyId < b.companyId ? -1 : 1))
  const start = sorted.findIndex(({ companyId }) => companyId > pivot)
  return start > 0 ? [...sorted.slice(start), ...sorted.slice(0, start)] : sorted
}

/**
 * The company's years at Skatteverket, asked on one member's connection after
 * another while Skatteverket answers that the person has no role for the
 * company. Sending an underlag needs none (income-tax-client.ts), so whoever
 * connected last may be the one who sent it and not one who may read about it.
 */
async function readStatuses(
  supabase: SupabaseClient,
  companyId: string,
  redovisare: string,
): Promise<{ outcome: IncomeTaxStatusOutcome; tokenUserId: string } | Extract<ResolvedReadAuth, { ok: false }>> {
  const withoutRole: string[] = []
  let refusal: SkatteverketAuthError | null = null
  for (;;) {
    const resolved = await resolveUserReadAuth(supabase, companyId, { exceptUserIds: withoutRole })
    if (!resolved.ok) {
      if (refusal) throw refusal
      return resolved
    }
    const tokenUserId = resolved.tokenUserId as string
    try {
      const actor = { companyId, userId: auditUserIdFor(resolved.auth) }
      return { outcome: await getIncomeTaxStatuses(resolved.auth, redovisare, actor), tokenUserId }
    } catch (err) {
      if (!(err instanceof SkatteverketAuthError) || err.code !== 'BEHORIGHET_SAKNAS') throw err
      refusal = err
      withoutRole.push(tokenUserId)
    }
  }
}

/**
 * Ask Skatteverket about every year whose newest underlag still waits for a
 * signature as far as is known (isOpen), one that replaces a filed return
 * included. One read per company answers all its years. Per-company failures
 * are kept in the results and never stop the other companies. Stops starting
 * new companies once `budgetMs` has passed; the next run starts somewhere
 * else in the list (companiesFrom).
 */
export async function checkUploadedIncomeTaxReturns(
  supabase: SupabaseClient,
  options: {
    now?: Date
    budgetMs?: number
    /** Where in company id order the run starts; a random point by default. For tests. */
    pivot?: string
  } = {},
): Promise<IncomeTaxStatusCheckResult[]> {
  const now = options.now ?? new Date()
  const started = Date.now()
  const results: IncomeTaxStatusCheckResult[] = []
  const uploaded = await awaitingYears(supabase, now)
  if (uploaded.size === 0) return results

  const kept = await keptStatuses(supabase)
  const waiting = [...uploaded].flatMap(([companyId, all]) => {
    if (!incomeTaxApiAvailable(companyId)) return []
    const years = all.filter((year) => isOpen(year, keptFor(kept, year), now))
    return years.length > 0 ? [{ companyId, years }] : []
  })
  const companies = companiesFrom(options.pivot ?? randomUUID(), waiting)

  for (const [index, { companyId, years }] of companies.entries()) {
    if (options.budgetMs !== undefined && Date.now() - started > options.budgetMs) {
      log.info('time budget reached', { asked: index, left: companies.length - index })
      break
    }
    try {
      if (!(await hasCapability(supabase, companyId, CAPABILITY.skatteverket))) continue

      const redovisare = await companyRedovisare(supabase, companyId)
      if (!redovisare || !isIncomeTaxIdentity(redovisare)) {
        for (const year of years) results.push({ ...ids(year), outcome: 'error', detail: 'no_legal_person_identity' })
        continue
      }

      const read = await readStatuses(supabase, companyId, redovisare)
      if ('reason' in read) {
        for (const year of years) results.push({ ...ids(year), outcome: 'no_connection', detail: read.reason })
        continue
      }
      const { outcome, tokenUserId } = read
      if (!outcome.ok) {
        for (const year of years) results.push({ ...ids(year), outcome: 'error', detail: `${outcome.kind}:${outcome.httpStatus}` })
        continue
      }

      const ctx = createExtensionContext(supabase, tokenUserId, companyId, 'skatteverket')
      for (const year of years) {
        const current = statusForYear(outcome.statuses, year.raTom)
        const state = await recordIncomeTaxStatus(ctx, year.fiscalPeriodId, {
          raTom: year.raTom,
          form: year.form,
          current,
          checkedAt: now.toISOString(),
        })
        if (!newlyFiled(year, keptFor(kept, year), state)) {
          results.push({ ...ids(year), outcome: 'waiting' })
          continue
        }
        if (incomeTaxApiEnvironment() === 'production') {
          await sendKvittensNotification(supabase, {
            companyId,
            userId: tokenUserId,
            kind: 'income_tax',
            period: `räkenskapsåret ${fiscalYearLabelOf(year.raTom) ?? year.raTom}`,
            kvittensnummer: null,
            filedAt: current?.statusDatum,
            // One mail per filing: a correction signed on a later day gets its own.
            referenceId: ['income_tax', companyId, year.raTom, current?.statusDatum].filter(Boolean).join('_'),
          })
        }
        results.push({ ...ids(year), outcome: 'filed' })
      }
    } catch (err) {
      if (err instanceof SkatteverketAuthError) {
        // A terminal session state flags the connection, on the token the
        // verdict was reached on, as the other status crons do. A missing
        // role (BEHORIGHET_SAKNAS) or a token without inkforetag
        // (ACCESS_DENIED) is no reason to ask for a new BankID login.
        const tokenRow = err.tokenRow
        if ((RECONSENT_ERROR_CODES as readonly string[]).includes(err.code) && tokenRow?.version) {
          await markNeedsReconsent(supabase, tokenRow.userId, companyId, err.code, tokenRow.version)
        }
      } else if (!skvUnreachable(err)) {
        log.error('income tax status check failed for a company', {
          companyId,
          error: err instanceof Error ? err.message : String(err),
        })
      }
      const detail = err instanceof SkatteverketAuthError ? err.code : skvUnreachable(err) ? 'unreachable' : 'error'
      for (const year of years) results.push({ ...ids(year), outcome: 'error', detail })
    }
  }
  return results
}

function ids(year: AwaitingYear): { companyId: string; fiscalPeriodId: string } {
  return { companyId: year.companyId, fiscalPeriodId: year.fiscalPeriodId }
}
