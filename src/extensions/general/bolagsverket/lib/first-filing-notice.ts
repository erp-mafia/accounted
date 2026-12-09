/**
 * The team hears about the first real filing.
 *
 * Bolagsverket asked, when it approved Accounted's filing software, to be told
 * when the first customer files in production, so it can follow that filing
 * up. Every upload Bolagsverket confirms in the prod environment offers itself
 * here; the first one claims the notice in bolagsverket_team_notices (one row
 * per framework, service role only) and mails the team
 * (getOpsAlertRecipients: OPS_ALERT_RECIPIENTS, else PEPPOL_ALERT_RECIPIENTS,
 * else SUPPORT_RECIPIENT_EMAIL) what Bolagsverket needs to find it: the
 * company, its organisationsnummer, the handling type and Bolagsverket's
 * idnummer. Every later upload finds the claim taken and sends nothing,
 * however close in time.
 *
 * Each framework has its own first filing (firstFilingNotice): the entry
 * point of the årsredovisning version the upload files, or that a
 * revisionsberättelse completes, decides, so the first K3 filing is told
 * whatever K2 filed before it. K2 keeps the key it always had,
 * 'first_prod_filing'; K3's is 'first_prod_filing_k3'. The entry point is
 * read from the version itself, and only from one the server locked
 * (noticeForVersion), never from a submission row.
 *
 * The claim is not decided from arsredovisning_submissions: a company member
 * may write their company's submission rows, so a forged row there could
 * suppress the notice. The claim table is written only here.
 *
 * Until the migration that creates the table has run (code ships before
 * migrations), the claim cannot be made: the notice is then sent anyway,
 * since a second mail costs less than a first filing nobody heard about.
 *
 * Never in the filing's way: a failed claim, read or mail is logged, never
 * thrown, and the mail is waited for at most FIRST_FILING_MAIL_WAIT_MS. Test and accept uploads, and self-hosted installations (which file
 * under their own agreement), send nothing. A mail that fails keeps its claim:
 * a later filing is not the first, and the error log carries the submission.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import { createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { getBranding } from '@/lib/branding/service'
import { getOpsAlertRecipients } from '@/lib/cron/watch'
import { getEmailService } from '@/lib/email/service'
import { escapeHtml } from '@/lib/email/user-text'
import { isSelfHosted } from '@/lib/env/public-flags'
import { formatOrgNumberDisplay } from '@/lib/invariants/org-number'
import { getEntryPoint } from '@/lib/bokslut/ixbrl/taxonomy/entry-points'
import type { ExtensionLogger } from '@/lib/extensions/types'

export interface FirstFilingUpload {
  environment: 'test' | 'accept' | 'prod'
  submissionId: string
  companyId: string
  handlingTyp: string
  idnummer: string
  fiscalPeriodId: string
  /**
   * The årsredovisning version the upload files, or the revisionsberättelse
   * completes (its submission's annual_report_version_id): the framework of
   * that version, once locked, picks the notice (noticeForVersion). Null
   * claims K2's notice.
   */
  annualReportVersionId: string | null
}

export type FirstFilingNoticeResult =
  | 'not_prod'
  | 'self_hosted'
  | 'not_first'
  | 'no_recipients'
  | 'no_email_service'
  | 'sent'
  | 'failed'

export type FirstFilingNotice = 'first_prod_filing' | 'first_prod_filing_k3'

/**
 * The notice an upload claims, one per framework, read from the
 * årsredovisning's entry point (its regelverk in the taxonomy registry). K2,
 * and an entry point the registry does not know, keep 'first_prod_filing'.
 */
export function firstFilingNotice(entryPoint: string | null): FirstFilingNotice {
  let regelverk: 'K2' | 'K3' | null = null
  try {
    regelverk = entryPoint ? getEntryPoint(entryPoint).regelverk : null
  } catch {
    // Not an årsredovisning entry point the registry knows: K2's notice, as before.
  }
  return regelverk === 'K3' ? 'first_prod_filing_k3' : 'first_prod_filing'
}

/**
 * The notice an upload claims, from the årsredovisning version it files or
 * completes. Only a version the server locked counts: finalized_at is set by
 * the lock alone (a member may insert a draft version, never a locked one, and
 * a locked version's entry point is immutable), so a submission row a member
 * wrote that points at a draft of theirs picks K2's notice, as every upload
 * did before. The service client reads across companies, so the company and
 * the year are matched here. A failed read throws: nothing is claimed under a
 * guessed framework, and the caller logs it with the submission.
 */
async function noticeForVersion(client: SupabaseClient, upload: FirstFilingUpload): Promise<FirstFilingNotice> {
  if (!upload.annualReportVersionId) return 'first_prod_filing'
  const { data, error } = await client
    .from('annual_report_versions')
    .select('entry_point, finalized_at')
    .eq('id', upload.annualReportVersionId)
    .eq('company_id', upload.companyId)
    .eq('fiscal_period_id', upload.fiscalPeriodId)
    .maybeSingle()
  if (error) throw error
  const version = data as { entry_point: string | null; finalized_at: string | null } | null
  return version?.finalized_at ? firstFilingNotice(version.entry_point) : 'first_prod_filing'
}

/**
 * How long the filing's answer waits for the team mail. The notice runs in
 * the upload's own request, after Bolagsverket confirmed it; a mail provider
 * that hangs must not hold the customer's answer, the upload event or the
 * händelse subscription behind it.
 */
export const FIRST_FILING_MAIL_WAIT_MS = 8_000

/** The table is not there yet: Postgres 42P01, or PostgREST's schema cache without it. */
const MISSING_TABLE_CODES = new Set(['42P01', 'PGRST205'])

/** Mails the team when this upload is the first one Bolagsverket confirmed in production. */
export async function noticeFirstProdFiling(
  upload: FirstFilingUpload,
  log: ExtensionLogger,
  serviceClient?: SupabaseClient,
): Promise<FirstFilingNoticeResult> {
  try {
    if (upload.environment !== 'prod') return 'not_prod'
    if (isSelfHosted()) return 'self_hosted'
    const recipients = getOpsAlertRecipients()
    if (recipients.length === 0) {
      log.warn('production filing to Bolagsverket: no team recipient for the first-filing notice', {
        submissionId: upload.submissionId,
      })
      return 'no_recipients'
    }
    const email = await getEmailService()
    if (!email.isConfigured()) {
      log.warn('production filing to Bolagsverket: no e-mail service for the first-filing notice', {
        submissionId: upload.submissionId,
      })
      return 'no_email_service'
    }

    // The version, the claim and the company are read across companies: only the service role may.
    const client = serviceClient ?? createServiceClientNoCookies()
    const notice = await noticeForVersion(client, upload)
    const { error: claimError } = await client
      .from('bolagsverket_team_notices')
      .insert({ notice, submission_id: upload.submissionId })
    if (claimError) {
      const code = (claimError as { code?: string }).code ?? ''
      if (code === '23505') return 'not_first'
      if (!MISSING_TABLE_CODES.has(code)) throw claimError
      log.warn('first-filing notice claim table missing: sending without a claim', {
        submissionId: upload.submissionId,
      })
    }

    const { data: company, error: companyError } = await client
      .from('companies')
      .select('name, org_number')
      .eq('id', upload.companyId)
      .maybeSingle()
    if (companyError) {
      log.error('first production filing to Bolagsverket: company lookup failed, mailing the company id', {
        submissionId: upload.submissionId,
        error: errorText(companyError),
      })
    }
    const row = company as { name: string | null; org_number: string | null } | null
    const orgnr = row?.org_number ? ` (${formatOrgNumberDisplay(row.org_number)})` : ''
    const lines = [
      `Bolag: ${row?.name ?? upload.companyId}${orgnr}`,
      `Handling: ${upload.handlingTyp}`,
      `Idnummer hos Bolagsverket: ${upload.idnummer}`,
    ]
    const k3 = notice === 'first_prod_filing_k3'
    const intro = k3
      ? 'Den första skarpa inlämningen av en K3-årsredovisning till Bolagsverket har gått iväg.'
      : 'Den första skarpa inlämningen till Bolagsverket har gått iväg.'
    const outro =
      'Bolagsverket bad att få veta när den första kunden lämnar in skarpt, så att de kan följa upp. Svara i tråden där de godkände testfilerna.'
    const subject = k3 ? 'Första skarpa K3-inlämningen till Bolagsverket' : 'Första skarpa inlämningen till Bolagsverket'
    const sending = email.sendEmail({
      to: recipients,
      subject: `[${getBranding().appName.toLowerCase()}] ${subject}`,
      text: [intro, '', ...lines.map((line) => `- ${line}`), '', outro].join('\n'),
      html: [
        `<p>${escapeHtml(intro)}</p>`,
        '<ul>',
        ...lines.map((line) => `<li>${escapeHtml(line)}</li>`),
        '</ul>',
        `<p>${escapeHtml(outro)}</p>`,
      ].join('\n'),
    })
    let gaveUp = false
    // Before the wait runs out the race below reports the answer (or rethrows to the
    // catch at the end); only a send that fails after the filing was answered needs
    // its own line. A provider usually answers a failure, it seldom throws one.
    const lateFailure = (reason: string) => {
      if (!gaveUp) return
      log.error('first production filing to Bolagsverket: the team mail failed after the wait', {
        alert: true,
        submissionId: upload.submissionId,
        error: reason,
      })
    }
    sending.then(
      (late) => {
        if (!late.success) lateFailure(late.error ?? 'send failed')
      },
      (err: unknown) => lateFailure(errorText(err)),
    )
    let timer: ReturnType<typeof setTimeout> | undefined
    const waited = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), FIRST_FILING_MAIL_WAIT_MS)
    })
    const answer = await Promise.race([sending, waited]).finally(() => clearTimeout(timer))
    if (answer === 'timeout') {
      gaveUp = true
      log.error('first production filing to Bolagsverket: the team mail did not answer in time and may not have gone out', {
        alert: true,
        submissionId: upload.submissionId,
        waitedMs: FIRST_FILING_MAIL_WAIT_MS,
      })
      return 'failed'
    }
    if (!answer.success) {
      log.error('first production filing to Bolagsverket: the team mail could not be sent', {
        alert: true,
        submissionId: upload.submissionId,
        reason: answer.error ?? 'send failed',
      })
      return 'failed'
    }
    log.info('first production filing to Bolagsverket: team told', { submissionId: upload.submissionId })
    return 'sent'
  } catch (err) {
    log.error('first production filing to Bolagsverket: could not claim or send the notice', {
      alert: true,
      submissionId: upload.submissionId,
      error: errorText(err),
    })
    return 'failed'
  }
}

/** A database error is a plain object with a message, not an Error. */
function errorText(err: unknown): string {
  if (err instanceof Error) return err.message
  if (typeof err === 'object' && err !== null && 'message' in err) return String((err as { message: unknown }).message)
  return String(err)
}
