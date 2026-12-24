/**
 * Failure-alert email for the cloud backup auto-sync.
 *
 * A backup that silently stops running is worse than no backup: the user
 * believes they are covered. The cron calls this when a connection goes
 * needs_reauth (retrying can never succeed) or when several consecutive
 * auto-syncs have failed. Manual syncs never alert: the user is watching.
 *
 * Best-effort by design: an alert failure must never fail the sync loop.
 * Throttling state (`last_alert_at`) lives on the schedule object and is
 * persisted by the caller. The body carries no bookkeeping data, only the
 * company name and the error summary.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { getEmailService } from '@/lib/email/service'
import { createLogger } from '@/lib/logger'
import { resolveMemberEmail } from '@/lib/notifications/member-email'
import { escapeHtml } from '@/lib/email/user-text'
import type { CloudReauthReason } from '../types'

const log = createLogger('cloud-backup-alert')

/** At most one alert email per company per throttle window. */
export const ALERT_THROTTLE_MS = 7 * 24 * 60 * 60 * 1000
/** Consecutive auto-sync failures before a repeated-failures alert fires. */
export const ALERT_FAILURE_THRESHOLD = 3

export type BackupAlertKind = 'needs_reauth' | 'repeated_failures'

export function shouldSendBackupAlert(params: {
  kind: BackupAlertKind
  consecutiveFailures: number
  lastAlertAt: string | null | undefined
  now?: Date
}): boolean {
  const now = params.now ?? new Date()
  if (params.lastAlertAt) {
    const last = new Date(params.lastAlertAt).getTime()
    if (Number.isFinite(last) && now.getTime() - last < ALERT_THROTTLE_MS) {
      return false
    }
  }
  if (params.kind === 'needs_reauth') return true
  return params.consecutiveFailures >= ALERT_FAILURE_THRESHOLD
}

export interface BackupAlertInput {
  companyId: string
  /** The user who configured the schedule: recipient candidate. */
  userId: string
  kind: BackupAlertKind
  consecutiveFailures: number
  errorMessage: string | null
  /** App origin used to build the reconnect link. */
  origin: string
  /**
   * Destination that failed ("Google Drive", "Dropbox"). Named in the mail so
   * a user backing up to both knows which one to reconnect. Defaults to Google
   * Drive for callers written before the second provider existed.
   */
  providerLabel?: string
  /**
   * Why a `needs_reauth` connection is paused. `missing_scope` gets its own
   * wording: reconnecting fixes it only if the person also ticks the storage
   * box this time. Absent reads as `token_revoked`.
   */
  reauthReason?: CloudReauthReason | null
}

export async function sendBackupFailureAlert(
  supabase: SupabaseClient,
  input: BackupAlertInput
): Promise<{ sent: boolean; reason?: string }> {
  try {
    const email = await getEmailService()
    if (!email.isConfigured()) return { sent: false, reason: 'email_not_configured' }

    const recipient = await resolveMemberEmail(supabase, input.companyId, input.userId)
    if (!recipient) {
      log.info('no authorised recipient for backup alert', { companyId: input.companyId })
      return { sent: false, reason: 'no_recipient' }
    }

    const companyName = await fetchCompanyName(supabase, input.companyId)
    const link = `${input.origin}/export#cloud-backup`
    const providerLabel = input.providerLabel || 'Google Drive'

    let subject: string
    let paragraphs: string[]
    if (input.kind === 'needs_reauth' && input.reauthReason === 'missing_scope') {
      subject = `Säkerhetskopieringen till ${providerLabel} är pausad`
      paragraphs = [
        `Den automatiska säkerhetskopieringen för ${companyName} är pausad: vi har ingen behörighet att spara filer i ditt ${providerLabel}, eftersom rutan för ${providerLabel} inte var ikryssad när kontot kopplades.`,
        `Koppla om ${providerLabel} och kryssa i rutan för ${providerLabel} när Google frågar.`,
      ]
    } else if (input.kind === 'needs_reauth') {
      subject = `Säkerhetskopieringen till ${providerLabel} är pausad`
      paragraphs = [
        `Den automatiska säkerhetskopieringen för ${companyName} är pausad: åtkomsten till ditt ${providerLabel}-konto har gått ut eller återkallats.`,
        `Koppla om ${providerLabel} för att återuppta säkerhetskopieringen.`,
      ]
    } else {
      subject = `Säkerhetskopieringen till ${providerLabel} misslyckas`
      paragraphs = [
        `Den automatiska säkerhetskopieringen för ${companyName} till ${providerLabel} har misslyckats ${input.consecutiveFailures} nätter i rad.`,
        input.errorMessage ? `Senaste fel: ${input.errorMessage}` : '',
        'Kontrollera anslutningen under Exportera.',
      ].filter(Boolean)
    }

    const text = [...paragraphs, '', link].join('\n\n')
    const html = [
      ...paragraphs.map((p) => `<p>${escapeHtml(p)}</p>`),
      `<p><a href="${escapeHtml(link)}">Öppna säkerhetskopiering</a></p>`,
    ].join('')

    const result = await email.sendEmail({ to: recipient, subject, text, html })
    if (!result.success) {
      log.warn('backup alert send failed', { companyId: input.companyId, error: result.error })
      return { sent: false, reason: 'send_failed' }
    }
    return { sent: true }
  } catch (err) {
    log.warn('backup alert failed', {
      companyId: input.companyId,
      error: err instanceof Error ? err.message : String(err),
    })
    return { sent: false, reason: 'error' }
  }
}

async function fetchCompanyName(
  supabase: SupabaseClient,
  companyId: string
): Promise<string> {
  // read-error-ignored: only the name in the mail, which "ditt företag" stands in for
  const { data } = await supabase
    .from('company_settings')
    .select('company_name')
    .eq('company_id', companyId)
    .maybeSingle()
  return (data?.company_name as string) || 'ditt företag'
}

