import type { SupabaseClient } from '@supabase/supabase-js'
import { createLogger } from '@/lib/logger'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { isMissingTableError } from '@/lib/bookkeeping/business-event-link'
import { hasCapability } from '@/lib/entitlements/has-capability'
import { CAPABILITY } from '@/lib/entitlements/keys'
import { companyRedovisare } from '@/lib/company/org-number'
import { createExtensionContext } from '@/lib/extensions/context-factory'
import { fiscalYearLabelOf } from '@/lib/bokslut/arsredovisning/flow/filing'
import { incomeTaxApiAvailable } from '@/lib/skatteverket/income-tax-api'
import { SkatteverketAuthError, skvUnreachable } from './api-client'
import { auditUserIdFor } from './audit'
import { getIncomeTaxStatuses, isIncomeTaxIdentity, statusForYear } from './income-tax-client'
import {
  incomeTaxStatusKey,
  readStoredIncomeTaxStatus,
  recordIncomeTaxStatus,
  SKV_STATUS_FILED,
  SKV_STATUS_FINAL_TAX,
} from './income-tax-status'
import { sendKvittensNotification } from './kvittens-notification'
import { resolveUserReadAuth } from './resolve-auth'
import { markNeedsReconsent, RECONSENT_ERROR_CODES } from './token-store'

const log = createLogger('skatteverket-income-tax-status-check')

/**
 * The scheduled status check for income tax returns put in Skatteverket's
 * eget utrymme through the Inkomstdeklaration 2-4 API (lib/income-tax-client.ts).
 * The return is filed when someone signs it on Mina sidor, which Accounted
 * does not see, so this asks Skatteverket, for every räkenskapsår with a
 * saved underlag that Skatteverket does not yet list as filed: "Initiativet
 * till begäran kan även ske genom schemaläggning" (Allmänna villkor
 * Inkomstdeklaration 2-4 avsnitt 5). What it answers is kept per year and, on
 * "Deklaration inlämnad", ticks off the year's deadline
 * (recordIncomeTaxStatus) and mails the person whose connection asked.
 *
 * It reads on a member's own BankID connection, as decided on 2026-12-14 (no
 * ombud role for this read). A connection lives about ten hours after its
 * BankID login, and Skatteverket loads the status once a night
 * (Tjänstebeskrivning v1.04 avsnitt 4.4), so a year is often seen as filed
 * only on a later day someone in the company connects: the check runs every
 * two hours to meet such a connection.
 */

/** How far back a saved underlag is still asked about. */
const WINDOW_DAYS = 400

export interface IncomeTaxStatusCheckResult {
  companyId: string
  fiscalPeriodId: string
  outcome: 'filed' | 'waiting' | 'no_connection' | 'error'
  detail?: string
}

interface AwaitingYear {
  companyId: string
  fiscalPeriodId: string
  form: 'INK2' | 'INK3'
  raTom: string
}

/** The years to ask about, newest saved upload per year, grouped by company. */
async function awaitingYears(supabase: SupabaseClient, now: Date): Promise<Map<string, AwaitingYear[]>> {
  const since = new Date(now.getTime() - WINDOW_DAYS * 24 * 60 * 60 * 1000).toISOString()
  let rows: Array<{ id: string; company_id: string; fiscal_period_id: string; form: string; ra_tom: string }>
  try {
    rows = await fetchAllRows(({ from, to }) =>
      supabase
        .from('income_tax_return_submissions')
        .select('id, company_id, fiscal_period_id, form, ra_tom')
        .eq('outcome', 'saved')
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
  const seen = new Set<string>()
  for (const row of rows) {
    const key = `${row.company_id}:${row.fiscal_period_id}`
    if (seen.has(key) || (row.form !== 'INK2' && row.form !== 'INK3')) continue
    seen.add(key)
    const years = byCompany.get(row.company_id) ?? []
    years.push({ companyId: row.company_id, fiscalPeriodId: row.fiscal_period_id, form: row.form, raTom: row.ra_tom })
    byCompany.set(row.company_id, years)
  }
  return byCompany
}

/** The years Skatteverket does not yet list as filed, by what was last kept. */
async function notYetFiled(supabase: SupabaseClient, years: AwaitingYear[]): Promise<AwaitingYear[]> {
  const { data, error } = await supabase
    .from('extension_data')
    .select('key, value')
    .eq('company_id', years[0].companyId)
    .eq('extension_id', 'skatteverket')
    .in('key', years.map((year) => incomeTaxStatusKey(year.fiscalPeriodId)))
  if (error) throw new Error(`stored income tax status read failed: ${error.message}`)
  const stored = new Map(
    ((data ?? []) as Array<{ key: string; value: unknown }>).map((row) => [row.key, readStoredIncomeTaxStatus(row.value)]),
  )
  return years.filter((year) => {
    const kept = stored.get(incomeTaxStatusKey(year.fiscalPeriodId))
    const status = kept && kept.raTom === year.raTom ? kept.current?.status : undefined
    return status !== SKV_STATUS_FILED && status !== SKV_STATUS_FINAL_TAX
  })
}

/**
 * Ask Skatteverket about every year with a saved underlag not yet seen filed.
 * One read per company answers all its years. Per-company failures are kept
 * in the results and never stop the other companies. Stops starting new
 * companies once `budgetMs` has passed.
 */
export async function checkUploadedIncomeTaxReturns(
  supabase: SupabaseClient,
  options: { now?: Date; budgetMs?: number } = {},
): Promise<IncomeTaxStatusCheckResult[]> {
  const now = options.now ?? new Date()
  const started = Date.now()
  const results: IncomeTaxStatusCheckResult[] = []
  const byCompany = await awaitingYears(supabase, now)

  for (const [companyId, uploaded] of byCompany) {
    if (options.budgetMs !== undefined && Date.now() - started > options.budgetMs) {
      log.info('time budget reached', { companies: results.length })
      break
    }
    if (!incomeTaxApiAvailable(companyId)) continue
    if (!(await hasCapability(supabase, companyId, CAPABILITY.skatteverket))) continue

    let years: AwaitingYear[] = []
    try {
      years = await notYetFiled(supabase, uploaded)
      if (years.length === 0) continue

      const redovisare = await companyRedovisare(supabase, companyId)
      if (!redovisare || !isIncomeTaxIdentity(redovisare)) {
        for (const year of years) results.push({ ...ids(year), outcome: 'error', detail: 'no_legal_person_identity' })
        continue
      }

      const resolved = await resolveUserReadAuth(supabase, companyId)
      if (!resolved.ok) {
        for (const year of years) results.push({ ...ids(year), outcome: 'no_connection', detail: resolved.reason })
        continue
      }

      const outcome = await getIncomeTaxStatuses(resolved.auth, redovisare, {
        companyId,
        userId: auditUserIdFor(resolved.auth),
      })
      if (!outcome.ok) {
        for (const year of years) results.push({ ...ids(year), outcome: 'error', detail: `${outcome.kind}:${outcome.httpStatus}` })
        continue
      }

      const tokenUserId = resolved.tokenUserId as string
      const ctx = createExtensionContext(supabase, tokenUserId, companyId, 'skatteverket')
      for (const year of years) {
        const current = statusForYear(outcome.statuses, year.raTom)
        await recordIncomeTaxStatus(ctx, year.fiscalPeriodId, {
          raTom: year.raTom,
          form: year.form,
          current,
          checkedAt: now.toISOString(),
        })
        if (current?.status !== SKV_STATUS_FILED) {
          results.push({ ...ids(year), outcome: 'waiting' })
          continue
        }
        await sendKvittensNotification(supabase, {
          companyId,
          userId: tokenUserId,
          kind: 'income_tax',
          period: `räkenskapsåret ${fiscalYearLabelOf(year.raTom) ?? year.raTom}`,
          kvittensnummer: null,
          filedAt: current.statusDatum,
          referenceId: `income_tax_${companyId}_${year.raTom}`,
        })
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
      for (const year of years.length > 0 ? years : uploaded) results.push({ ...ids(year), outcome: 'error', detail })
    }
  }
  return results
}

function ids(year: AwaitingYear): { companyId: string; fiscalPeriodId: string } {
  return { companyId: year.companyId, fiscalPeriodId: year.fiscalPeriodId }
}
