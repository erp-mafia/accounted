import type { SupabaseClient } from '@supabase/supabase-js'
import { isMissingTableError } from '@/lib/bookkeeping/business-event-link'
import { createLogger } from '@/lib/logger'
import { incomeTaxApiEnvironment } from '@/lib/skatteverket/income-tax-api'
import type { IncomeTaxUploadOutcome } from './income-tax-client'

const log = createLogger('skatteverket-income-tax-submissions')

/**
 * The record of each INK2 or INK3 put in Skatteverket's eget utrymme
 * (income_tax_return_submissions, append-only): what was sent, what
 * Skatteverket answered, and the archived package.
 */

/** What came of an upload: Skatteverket's answer, or no answer at all. */
export type IncomeTaxUploadResult =
  | IncomeTaxUploadOutcome
  | {
      /** Skatteverket gave no answer in time: whether the underlag was saved is unknown. */
      kind: 'unknown'
      messageSv: string
    }

/**
 * The outcomes that may have put an underlag in eget utrymme: it was saved, or
 * the answer does not say. After any other nothing was kept there.
 */
export const MAY_BE_SAVED: ReadonlyArray<IncomeTaxUploadResult['kind']> = ['saved', 'unknown', 'skv_failing']

export interface IncomeTaxSubmission {
  id: string
  form: 'INK2' | 'INK3'
  ra_tom: string
  outcome: IncomeTaxUploadResult['kind']
  mottaget: string | null
  signing_url: string | null
  skv_errors: string[] | null
  opens_on: string | null
  xbrl_sha256: string
  document_id: string | null
  user_id: string
  created_at: string
}

const COLUMNS =
  'id, form, ra_tom, outcome, mottaget, signing_url, skv_errors, opens_on, xbrl_sha256, document_id, user_id, created_at'

/**
 * Record one attempt. Never throws: the upload already happened at
 * Skatteverket, and the person still gets its answer. A table that has not
 * reached the database yet (the code ships before the migration) is logged
 * as a warning, any other failure as an error.
 */
export async function recordIncomeTaxSubmission(
  supabase: SupabaseClient,
  row: {
    companyId: string
    fiscalPeriodId: string
    form: 'INK2' | 'INK3'
    raTom: string
    taxonomyVersion: string
    environment: 'test' | 'production'
    result: IncomeTaxUploadResult
    xbrlSha256: string
    documentId: string | null
    userId: string
  },
): Promise<void> {
  const { result } = row
  const { error } = await supabase.from('income_tax_return_submissions').insert({
    company_id: row.companyId,
    fiscal_period_id: row.fiscalPeriodId,
    form: row.form,
    ra_tom: row.raTom,
    taxonomy_version: row.taxonomyVersion,
    environment: row.environment,
    outcome: result.kind,
    mottaget: result.kind === 'saved' ? result.mottaget : null,
    signing_url: result.kind === 'saved' ? result.signingUrl : null,
    skv_errors: result.kind === 'refused' ? result.errors : null,
    opens_on: result.kind === 'not_open' ? result.opensOn : null,
    xbrl_sha256: row.xbrlSha256,
    document_id: row.documentId,
    user_id: row.userId,
  })
  if (!error) return
  if (isMissingTableError(error)) {
    log.warn('income_tax_return_submissions is not there yet: the upload is not recorded', {
      companyId: row.companyId,
      outcome: result.kind,
    })
    return
  }
  log.error('income tax upload not recorded', { companyId: row.companyId, outcome: result.kind, error: error.message })
}

/** A year's attempts read for the page: more than anybody sends for one year. */
const ATTEMPTS_READ = 200

/** An attempt, and when the newest underlag before it that may have been saved was sent. */
export interface IncomeTaxAttempt {
  submission: IncomeTaxSubmission
  earlierAt: string | null
}

export interface IncomeTaxAttempts {
  /** The newest attempt, whatever came of it. */
  latest: IncomeTaxAttempt | null
  /** The newest saved one: it is, or was, in eget utrymme, where a later refused attempt leaves it. */
  latestSaved: IncomeTaxAttempt | null
  /** The newest one whose answer does not say whether it was saved; null when one saved after it took its place. */
  latestUnclear: IncomeTaxAttempt | null
}

/**
 * The year's attempts that say what may be in eget utrymme. Only what was sent
 * to the Skatteverket service asked here, so that an upload to the test
 * service is never shown as one waiting at the real one, and for the year as
 * it ends now: one sent before the räkenskapsår was re-dated is for a year the
 * company no longer has. None while the table is not there yet.
 */
export async function latestIncomeTaxSubmissions(
  supabase: SupabaseClient,
  companyId: string,
  year: { fiscalPeriodId: string; raTom: string },
): Promise<IncomeTaxAttempts> {
  const { data, error } = await supabase
    .from('income_tax_return_submissions')
    .select(COLUMNS)
    .eq('company_id', companyId)
    .eq('fiscal_period_id', year.fiscalPeriodId)
    .eq('ra_tom', year.raTom)
    .eq('environment', incomeTaxApiEnvironment())
    .order('created_at', { ascending: false })
    .limit(ATTEMPTS_READ)
  if (error) {
    if (isMissingTableError(error)) return { latest: null, latestSaved: null, latestUnclear: null }
    throw new Error(`income tax submissions read failed: ${error.message}`)
  }
  const rows = (data ?? []) as IncomeTaxSubmission[]
  const attempt = (index: number): IncomeTaxAttempt | null =>
    rows[index]
      ? {
          submission: rows[index],
          earlierAt: rows.slice(index + 1).find((row) => MAY_BE_SAVED.includes(row.outcome))?.created_at ?? null,
        }
      : null
  const mayBeSaved = attempt(rows.findIndex((row) => MAY_BE_SAVED.includes(row.outcome)))
  return {
    latest: attempt(0),
    latestSaved: attempt(rows.findIndex((row) => row.outcome === 'saved')),
    latestUnclear: mayBeSaved?.submission.outcome === 'saved' ? null : mayBeSaved,
  }
}
