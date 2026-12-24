/**
 * The declarations a company has sent to Skatteverket and nobody has signed
 * (lib/worklist/types.ts return_to_sign). A momsdeklaration locked for signing
 * and an arbetsgivardeklaration with a signing link count as filed only when
 * someone signs them with BankID, and Skatteverket reminds nobody.
 *
 * The state Accounted stores says that a return was sent, not that it is still
 * unsigned: whoever signs does it on Skatteverket's site, and Accounted learns
 * of it by asking. A row that asks for a signature already made is worse than
 * none, so a return is listed only when Accounted has looked at Skatteverket
 * lately, and long enough after the return was sent for a signature made at
 * once to have shown (LookRule). Where it can no longer look (no ombud,
 * a revoked one, an outage) it does not know, and the period's deadline row
 * stands as before. What a look is differs:
 *
 * - The momsdeklaration: Skatteverket's list of filed returns for the period
 *   (/inlamnat), which the kvittens cron reads every second hour as the
 *   company's ombud. It holds a signed return at once, and nearly everyone
 *   signs within the hour. Each read is in the audit log.
 * - The arbetsgivardeklaration: its receipts are read only in a person's own
 *   BankID session, which is over the same day. After that the skattekonto
 *   tells, read daily as ombud: a filed month shows there within a day or two,
 *   a weekend included. It tells nothing about a month with nothing to pay or
 *   a correction of a filed month, and nothing where it has never shown an
 *   arbetsgivardeklaration at all: those are not listed. Nor is one that no
 *   longer says what its salary runs say.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { agiPeriodFiled } from '@/lib/deadlines/agi-period-filed'
import { formatAgiPeriodDashed } from '@/lib/deadlines/agi-reporting-period'
import { isOpenDeadline } from '@/lib/deadlines/open'
import { dbError } from '@/lib/errors/db-error'
import { deriveAgiFilingState, type AgiFilingRun, type AgiSubmissionState } from '@/lib/salary/agi-submission-state'
import { readStoredSubmission, vatLockCorrectsFiling, vatLockOf } from '@/lib/skatteverket/inlamnat'
import { vatDraftDeletionDay, vatDraftPastRetention } from '@/lib/skatteverket/vat-draft-retention'
import { getAgiFilingDueDate } from '@/lib/tax/deadline-config'
import { readAgiMonthsOnSkattekonto } from '@/lib/tax/skattekonto-declared-periods'
import { vatFilingDeadlineType, type VatFilingPeriodType } from '@/lib/vat/filing-record'
import { vatPeriodDeadline } from '@/lib/vat/filing-record-store'
import { vatReturnToSignHref } from '@/lib/vat/period-selection'
import type { ReturnToSignDue } from './types'

const HOUR_MS = 60 * 60 * 1000
interface LookRule {
  /** A look tells from this long after the return was sent. */
  tellsAfterMs: number
  /** And for this long: a few readings missed in a row mean that Accounted can no longer look. */
  validMs: number
}
/** Read every second hour. */
const VAT_LOOK: LookRule = { tellsAfterMs: 12 * HOUR_MS, validMs: 6 * HOUR_MS }
/** Read daily. */
const AGI_LOOK: LookRule = { tellsAfterMs: 72 * HOUR_MS, validMs: 48 * HOUR_MS }

const VAT_KEY = /^submission_(\d{6})$/
const AGI_KEY = /^agi_submission_(\d{4})-?(\d{2})$/
/** Stamped by the skattekonto sync once the rows it read are stored. */
const SKATTEKONTO_SYNCED_KEY = 'skattekonto_last_synced_at'

interface StoredRow {
  key: string
  value: unknown
}

/** The earliest look (epoch ms) that shows, now, that a return sent at `sentAt` is unsigned. */
function looksCountFrom(sentAt: string, look: LookRule, now: Date): number {
  return Math.max(Date.parse(sentAt) + look.tellsAfterMs, now.getTime() - look.validMs)
}

/**
 * The returns to sign, the most pressing first. Throws when something cannot
 * be read: the caller then lists none and says that the count failed.
 */
export async function readReturnsToSign(
  supabase: SupabaseClient,
  companyId: string,
  now: Date = new Date(),
): Promise<ReturnToSignDue[]> {
  const { data, error } = await supabase
    .from('extension_data')
    .select('key, value')
    .eq('company_id', companyId)
    .eq('extension_id', 'skatteverket')
    .or(`key.like.submission_%,key.like.agi_submission_%,key.eq.${SKATTEKONTO_SYNCED_KEY}`)
  if (error) throw dbError(error, 'stored Skatteverket submissions read failed')
  const stored = (data ?? []) as StoredRow[]
  const found = await Promise.all([
    ...stored.map((row) => vatReturnToSign(supabase, companyId, row, now)),
    agiReturnsToSign(supabase, companyId, stored, now),
  ])
  return found
    .flat()
    .filter((item) => item !== null)
    .sort((a, b) => (a.sign_by ?? '').localeCompare(b.sign_by ?? ''))
}

async function vatReturnToSign(
  supabase: SupabaseClient,
  companyId: string,
  { key, value }: StoredRow,
  now: Date,
): Promise<ReturnToSignDue | null> {
  const redovisningsperiod = VAT_KEY.exec(key)?.[1]
  const lock = redovisningsperiod ? vatLockOf(value) : null
  if (!redovisningsperiod || !lock?.lockedAt || vatDraftPastRetention(lock.lockedAt, now)) return null
  const place = storedVatPeriod(value)
  if (!place) return null

  const correction = vatLockCorrectsFiling(lock)
  const { data: look, error } = await supabase
    .from('skatteverket_api_audit_log')
    .select('response_status, user_id')
    .eq('company_id', companyId)
    .eq('endpoint', 'inlamnat')
    .eq('redovisningsperiod', redovisningsperiod)
    .eq('outcome', 'ok')
    .gte('created_at', new Date(looksCountFrom(lock.lockedAt, VAT_LOOK, now)).toISOString())
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle()
  if (error) throw dbError(error, 'reads of filed returns could not be read')
  // The newest look decides: Skatteverket has nothing on file for the period
  // (404). For a correction it has the filing that is corrected (200), and only
  // the kvittens cron's look (nobody asked: no user) says no more is there: it
  // marks the lock as signed when the list holds a newer filing. The Moms page
  // reads the same list and leaves the lock as it is.
  if (look?.response_status !== (correction ? 200 : 404)) return null
  if (correction && look.user_id !== null) return null

  const { due_date, tax_period } = await vatPeriodDeadline(supabase, companyId, place)
  const deleted_on = vatDraftDeletionDay(lock.lockedAt)
  const base = {
    kind: 'vat',
    period_type: place.periodType,
    year: place.year,
    period: place.period,
    tax_period,
    deleted_on,
    href: vatReturnToSignHref(tax_period),
  } as const
  // The period is on file already, and so is its deadline: what waits is a change to it.
  if (correction) return { ...base, correction: true, due_date: null, sign_by: deleted_on, deadline_ids: [] }
  const deadline = await periodDeadline(supabase, companyId, vatFilingDeadlineType(place.periodType), tax_period)
  if (deadline.settled) return null
  const sign_by = due_date && deleted_on && deleted_on < due_date ? deleted_on : (due_date ?? deleted_on)
  return { ...base, correction: false, due_date, sign_by, deadline_ids: deadline.asking }
}

/** The period a stored lock was taken for; null for a state from before it was stored. */
function storedVatPeriod(value: unknown): { periodType: VatFilingPeriodType; year: number; period: number } | null {
  const { periodType, year, period } = readStoredSubmission(value) ?? {}
  if (periodType !== 'monthly' && periodType !== 'quarterly' && periodType !== 'yearly') return null
  return typeof year === 'number' && typeof period === 'number' ? { periodType, year, period } : null
}

async function agiReturnsToSign(
  supabase: SupabaseClient,
  companyId: string,
  stored: readonly StoredRow[],
  now: Date,
): Promise<ReturnToSignDue[]> {
  const synced = Date.parse(String(stored.find((row) => row.key === SKATTEKONTO_SYNCED_KEY)?.value))
  const waiting = new Map<string, AgiSubmissionState>()
  for (const { key, value } of stored) {
    const month = AGI_KEY.exec(key)
    const state = month ? readStoredSubmission(value) : null
    if (!month || state?.status !== 'awaiting_signing' || typeof state.updatedAt !== 'string') continue
    if (synced >= looksCountFrom(state.updatedAt, AGI_LOOK, now)) waiting.set(`${month[1]}-${month[2]}`, state as AgiSubmissionState)
  }
  if (waiting.size === 0) return []

  const [{ data, error }, onSkattekonto] = await Promise.all([
    supabase
      .from('agi_declarations')
      .select('period_year, period_month, status, salary_run_id, salary_run_ids, total_tax, total_avgifter')
      .eq('company_id', companyId)
      .eq('status', 'pending_signature'),
    readAgiMonthsOnSkattekonto(supabase, companyId),
  ])
  if (error) throw dbError(error, 'agi_declarations read failed')
  if (onSkattekonto.size === 0) return []

  const found: ReturnToSignDue[] = []
  for (const declaration of data ?? []) {
    const period = { periodYear: declaration.period_year as number, periodMonth: declaration.period_month as number }
    const taxPeriod = formatAgiPeriodDashed(period)
    const submission = waiting.get(taxPeriod)
    const runId = declaration.salary_run_id as string | null
    if (!submission || !runId || onSkattekonto.has(taxPeriod)) continue
    if (!(Number(declaration.total_tax) + Number(declaration.total_avgifter) > 0)) continue
    const covered = (declaration.salary_run_ids as string[] | null)?.length ? (declaration.salary_run_ids as string[]) : [runId]
    if (!(await saysWhatRunsSay(supabase, companyId, covered, submission))) continue
    const filing = await agiPeriodFiled(supabase, companyId, period, { status: declaration.status as string })
    if (!filing.ok) throw dbError(filing.error, 'filed AGI months could not be read')
    if (filing.filed) continue
    const deadline = await periodDeadline(supabase, companyId, 'arbetsgivardeklaration', taxPeriod)
    if (deadline.settled) continue
    const dueDate = deadline.due_date ?? (await agiDueDate(supabase, companyId, period))
    found.push({
      kind: 'agi',
      period_type: 'monthly',
      year: period.periodYear,
      period: period.periodMonth,
      tax_period: taxPeriod,
      correction: false,
      due_date: dueDate,
      deleted_on: null,
      sign_by: dueDate,
      deadline_ids: deadline.asking,
      href: `/salary/runs/${runId}`,
    })
  }
  return found
}

/**
 * Whether the declaration sent still says what the salary runs it covers say.
 * A corrected run has other figures, and so has a declaration made anew since:
 * neither is to be signed (the run's page warns of the second). A run that is
 * not booked yet has no signing link on its page.
 */
async function saysWhatRunsSay(
  supabase: SupabaseClient,
  companyId: string,
  runIds: string[],
  submission: AgiSubmissionState,
): Promise<boolean> {
  const { data, error } = await supabase
    .from('salary_runs')
    .select('id, status, agi_generated_at, agi_submitted_at')
    .eq('company_id', companyId)
    .in('id', runIds)
  if (error) throw dbError(error, 'salary_runs read failed')
  const runs = (data ?? []) as Array<AgiFilingRun & { status: string }>
  return (
    runs.length === runIds.length &&
    runs.every((run) => run.status === 'booked' && deriveAgiFilingState(run, submission) === 'awaiting_signing')
  )
}

async function agiDueDate(
  supabase: SupabaseClient,
  companyId: string,
  period: { periodYear: number; periodMonth: number },
): Promise<string | null> {
  const { data, error } = await supabase
    .from('company_settings')
    .select('vat_registered, vat_taxable_base_over_40m')
    .eq('company_id', companyId)
    .maybeSingle()
  if (error) throw dbError(error, 'company_settings read failed')
  return getAgiFilingDueDate(period.periodYear, period.periodMonth, {
    vat_registered: data?.vat_registered === true,
    vat_taxable_base_over_40m: data?.vat_taxable_base_over_40m === true,
  })
}

/**
 * The period in the deadline list. `settled`: a person or a kvittens has
 * completed its row, or a person has dismissed it. `asking`: its rows that
 * stand in Att göra now, by the predicate of countDeadlinesNeedingAction.
 */
async function periodDeadline(
  supabase: SupabaseClient,
  companyId: string,
  type: string,
  taxPeriod: string,
): Promise<{ settled: boolean; due_date: string | null; asking: string[] }> {
  const { data, error } = await supabase
    .from('deadlines')
    .select('id, due_date, status, is_completed, dismissed_at')
    .eq('company_id', companyId)
    .eq('tax_deadline_type', type)
    .eq('tax_period', taxPeriod)
  if (error) throw dbError(error, 'deadlines read failed')
  const rows = (data ?? []) as Array<{ id: string; due_date: string | null; status: string | null; is_completed: boolean; dismissed_at: string | null }>
  return {
    settled: rows.some((row) => !isOpenDeadline(row)),
    due_date: rows[0]?.due_date ?? null,
    asking: rows.filter((row) => row.status === 'action_needed' || row.status === 'overdue').map((row) => row.id),
  }
}
