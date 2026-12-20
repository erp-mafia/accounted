import { NextResponse } from 'next/server'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { Logger } from '@/lib/logger'
import { withCronContext } from '@/lib/api/with-cron-context'
import { createServiceRoleClient } from '@/lib/supabase/service-client'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { liveCompanyIds } from '@/lib/company/live-company'
import { arkivBrainRollout, isArkivBrainEnabled } from '@/lib/arkiv/flag'
import { deriveCompanyFacts } from '@/lib/arkiv/facts/derive-company'
import { getBASReference } from '@/lib/bookkeeping/bas-reference'
import { observeObligations } from '@/lib/arkiv/agreements/observe'
import { needsRederivation } from '@/lib/arkiv/agreements/store'
import { todayIso } from '@/lib/arkiv/agreements/dates'
import { enqueueDocumentJob } from '@/lib/documents/jobs/queue'
import { commitmentsEnabledFor, commitmentsRolloutConfigured } from '@/lib/env/commitments-switch'
import { refreshManualAgreements } from '@/lib/commitments/agreements'
import { getErrorMessage } from '@/lib/errors/get-error-message'

/**
 * GET /api/arkiv/derive/cron
 * Arkiv phase 4, daily: compares every company's expected payments with its
 * bank transactions (matched, missed; observation only), and queues a fresh
 * derivation for agreements older than a week so the schedule keeps rolling
 * a year ahead. Then recomputes each rollout company's facts from the
 * ledger, the registers and the Bolagsverket snapshot (phase 10, step 1).
 *
 * Bolaget (BOLAGET_COMPANY_IDS): the agreements a person registered by hand
 * keep their schedule rolling (expected payments a year ahead, notice and
 * end dates) and are observed against the bank too, also for a company
 * outside the brain rollout. The brain's own pass is unchanged.
 *
 * An archived company is left out of every pass (lib/company/live-company.ts).
 *
 * One company failing never stops the others: before, the first company
 * whose observation threw ended the run for every company after it, the same
 * way every night. Every failure of the run (observation, facts, manual
 * agreements) is reported as one error with the companies named, and the
 * run answers 500 only when every observed company failed.
 *
 * Every company is reached every day: the passes take all of them, not a
 * fixed first 50. Should a run near the function's time limit, the companies
 * left are counted as skipped and logged, and the next day's run starts its
 * walk at another place in the list (rotatedForDay), so no company is
 * skipped day after day.
 */
export const maxDuration = 300

const REDERIVE_LIMIT = 100
/** Stop starting new companies after this long, well inside maxDuration. */
const RUN_BUDGET_MS = 240_000

/**
 * The list started at a place that moves one step each day: when a run is cut
 * short, the next day's run reaches the companies this one did not.
 */
function rotatedForDay<T>(items: readonly T[], today: string): T[] {
  if (items.length === 0) return []
  const day = Math.floor(Date.parse(`${today}T00:00:00Z`) / 86_400_000)
  const offset = ((day % items.length) + items.length) % items.length
  return [...items.slice(offset), ...items.slice(0, offset)]
}

interface AgreementRow {
  company_id: string
  source_document_id: string
  derived_at: string
}

interface ManualAgreementCompanyRow {
  company_id: string
}

export const GET = withCronContext('arkiv.derive', async (_request, ctx) => {
  const supabase = createServiceRoleClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!)
  const today = todayIso()
  const deadline = Date.now() + RUN_BUDGET_MS
  const outOfTime = () => Date.now() > deadline
  try {
    // Paged, oldest derivation first: PostgREST cuts a single read at 1000 rows, which hid the
    // rollout companies whose agreements sorted past it. id breaks derived_at ties for stable pages.
    const data = await fetchAllRows<AgreementRow>((range) =>
      supabase
        .from('agreements')
        .select('company_id, source_document_id, derived_at')
        // The documents' agreements only: a manual one has no document to re-derive.
        .not('source_document_id', 'is', null)
        .order('derived_at', { ascending: true })
        .order('id', { ascending: true })
        .range(range.from, range.to),
    )
    const inBrain = data.filter((a) => isArkivBrainEnabled(a.company_id))
    const live = await liveCompanyIds(supabase, inBrain.map((a) => a.company_id))
    const agreements = inBrain.filter((a) => live.has(a.company_id))
    const companies = rotatedForDay([...new Set(agreements.map((a) => a.company_id))], today)

    const totals = { companies: companies.length, checked: 0, matched: 0, missed: 0, rederived: 0, failed: 0, skipped: 0 }
    const failedCompanies = new Set<string>()
    const observed = new Set<string>()
    const reason = (err: unknown): string => (err instanceof Error ? err.message : String(err))
    for (const companyId of companies) {
      if (outOfTime()) {
        totals.skipped++
        continue
      }
      observed.add(companyId)
      try {
        const summary = await observeObligations(supabase, companyId, today)
        totals.checked += summary.checked
        totals.matched += summary.matched
        totals.missed += summary.missed
      } catch (err) {
        totals.failed++
        failedCompanies.add(companyId)
        ctx.log.warn('obligations not observed', { company: companyId, reason: reason(err) })
      }
    }
    for (const agreement of agreements.filter((a) => needsRederivation(a.derived_at)).slice(0, REDERIVE_LIMIT)) {
      if (await enqueueDocumentJob(supabase, agreement.company_id, agreement.source_document_id, 'derive')) totals.rederived++
    }
    // Bolaget: only when the rollout names a company, so the brain's pass runs exactly as before otherwise.
    const manual = commitmentsRolloutConfigured() ? await refreshManualCompanies(supabase, today, observed, ctx.log, failedCompanies, outOfTime) : null
    // Company facts for every company in the rollout: a listed rollout names them; `*` waits for the brain to open to everyone.
    const rollout = arkivBrainRollout()
    const factsFor = rollout === 'all' ? [] : rotatedForDay([...(await liveCompanyIds(supabase, rollout))], today)
    const facts = { companies: factsFor.length, recorded: 0, retired: 0, failed: 0, skipped: 0 }
    for (const companyId of factsFor) {
      if (outOfTime()) {
        facts.skipped++
        continue
      }
      try {
        const out = await deriveCompanyFacts(supabase, companyId, today, (account) => getBASReference(account)?.account_name ?? null)
        facts.recorded += out.recorded
        facts.retired += out.retired
      } catch (err) {
        facts.failed++
        failedCompanies.add(companyId)
        ctx.log.warn('company facts not derived', { company: companyId, reason: reason(err) })
      }
    }
    ctx.log.info('arkiv derive', { ...totals, facts, ...(manual ? { manual } : {}) })
    const skipped = totals.skipped + facts.skipped + (manual?.skipped ?? 0)
    if (skipped > 0) {
      // The next day's run starts elsewhere in the list (rotatedForDay).
      ctx.log.warn('arkiv derive ran out of time; companies left for the next run', { observation: totals.skipped, manual: manual?.skipped ?? 0, facts: facts.skipped })
    }
    if (failedCompanies.size > 0) {
      // One error per run: each failure is a warning above with its reason.
      ctx.log.error('arkiv derive failed for some companies', {
        observeFailed: totals.failed,
        factsFailed: facts.failed,
        manualFailed: manual?.failed ?? 0,
        companies: [...failedCompanies].slice(0, 20),
      })
    }
    const allFailed = observed.size > 0 && totals.failed === observed.size
    return NextResponse.json({ ok: !allFailed, ...totals, facts, ...(manual ? { manual } : {}) }, { status: allFailed ? 500 : 200 })
  } catch (err) {
    ctx.log.error('arkiv derive failed', { reason: err instanceof Error ? err.message : String(err) })
    return NextResponse.json({ ok: false, error: getErrorMessage(err) }, { status: 500 })
  }
})

/**
 * The manual agreements of every company in the Bolaget rollout: their
 * schedules are refreshed, and their obligations observed unless the brain
 * pass above already observed the company. Fails open: a company that
 * fails is logged and skipped, and a table not yet migrated skips the pass,
 * so the brain's result above stands either way.
 */
async function refreshManualCompanies(
  supabase: SupabaseClient,
  today: string,
  observedByBrain: Set<string>,
  log: Logger,
  failedCompanies: Set<string>,
  outOfTime: () => boolean,
): Promise<{ companies: number; refreshed: number; checked: number; matched: number; missed: number; failed: number; skipped: number }> {
  const out = { companies: 0, refreshed: 0, checked: 0, matched: 0, missed: 0, failed: 0, skipped: 0 }
  let rows: ManualAgreementCompanyRow[]
  try {
    rows = await fetchAllRows<ManualAgreementCompanyRow>((range) =>
      supabase
        .from('agreements')
        .select('company_id')
        .eq('origin', 'manual')
        .eq('status', 'active')
        .order('id', { ascending: true })
        .range(range.from, range.to),
    )
  } catch (err) {
    log.warn('manual agreements not read', { reason: err instanceof Error ? err.message : String(err) })
    return out
  }
  const live = await liveCompanyIds(supabase, rows.map((r) => r.company_id).filter((id) => commitmentsEnabledFor(id)))
  const companies = rotatedForDay([...live], today)
  out.companies = companies.length
  for (const companyId of companies) {
    if (outOfTime()) {
      out.skipped++
      continue
    }
    try {
      const { agreementIds, refreshed } = await refreshManualAgreements(supabase, companyId, today)
      out.refreshed += refreshed
      if (observedByBrain.has(companyId)) continue
      const summary = await observeObligations(supabase, companyId, today, { agreementIds })
      out.checked += summary.checked
      out.matched += summary.matched
      out.missed += summary.missed
    } catch (err) {
      out.failed++
      failedCompanies.add(companyId)
      log.warn('manual agreements not refreshed', { company: companyId, reason: err instanceof Error ? err.message : String(err) })
    }
  }
  return out
}
