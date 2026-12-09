/**
 * The automatic reminder: a signer who has not signed is mailed again before
 * their link runs out, without the sender having to remember Påminn. Run
 * once a day by /api/signing-requests/reminders/cron.
 *
 * The rule, the same for every request and kept on the signer's own dates
 * (no state of its own): a pending signer with an address is due once
 * SIGNING_AUTO_REMIND_BEFORE_MS or less is left and nothing has been mailed
 * to them for SIGNING_AUTO_REMIND_QUIET_MS (the request, Påminn, or an
 * earlier automatic reminder). On a two-week request that is one reminder
 * three days before the end and one on the last day; on a short one, at most
 * one; a request that runs a day or two gets none. Påminn in that window
 * counts as the reminder, so nobody is mailed twice in two days.
 *
 * The reminder is the same as Påminn (requests.ts sendSignerReminder): a new
 * link, and the one already in the signer's inbox keeps working.
 *
 * Left out: the board's årsredovisning (its own errand, with the signers in
 * the app), companies where signing is switched off or archived, and signers
 * without an address (only the sender holds their link).
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import type { Logger } from '@/lib/logger'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { sendSignerReminder } from './requests'
import { signingSwitchedOn } from './switched-on'
import { SIGNING_AUTO_REMIND_BEFORE_MS, SIGNING_AUTO_REMIND_QUIET_MS, SIGNING_SESSION_ACTIVE_MS, type SigningRequestRow, type SigningSignerRow } from './types'

/** Requests whose signers are read in one go. */
const AUTO_REMIND_REQUEST_BATCH = 200

export interface AutoReminderInput {
  /** The request's own status (open) and when its links run out. */
  requestStatus: SigningRequestRow['status']
  expiresAt: string
  createdAt: string
  signerStatus: SigningSignerRow['status']
  email: string | null
  linkSentAt: string | null
  lastRemindedAt: string | null
  /** A BankID signing the signer started: a new link would end it, so a recent one waits for the next run. */
  sessionStartedAt: string | null
}

/** Whether this signer is due an automatic reminder at `now`. */
export function autoReminderDue(input: AutoReminderInput, now: number): boolean {
  if (input.requestStatus !== 'open' || input.signerStatus !== 'pending' || !input.email) return false
  const left = new Date(input.expiresAt).getTime() - now
  if (left <= 0 || left > SIGNING_AUTO_REMIND_BEFORE_MS) return false
  if (input.sessionStartedAt && now - new Date(input.sessionStartedAt).getTime() < SIGNING_SESSION_ACTIVE_MS) return false
  const lastMail = Math.max(
    new Date(input.createdAt).getTime(),
    input.linkSentAt ? new Date(input.linkSentAt).getTime() : 0,
    input.lastRemindedAt ? new Date(input.lastRemindedAt).getTime() : 0,
  )
  return now - lastMail >= SIGNING_AUTO_REMIND_QUIET_MS
}

export interface AutoReminderRun {
  /** Open requests whose links run out within the window. */
  requests: number
  reminded: number
  /** Due, but the mail did not go out: its time is given back, so the next daily run tries again. */
  notMailed: number
  failed: number
}

/** Mail every signer due an automatic reminder at `now`. One signer failing never stops the others. */
export async function sendDueSigningReminders(service: SupabaseClient, log: Logger, now: number = Date.now()): Promise<AutoReminderRun> {
  const run: AutoReminderRun = { requests: 0, reminded: 0, notMailed: 0, failed: 0 }
  // Every open request in the window (PostgREST hands out at most 1 000 rows a read): the window bounds the count.
  const windowRows = await fetchAllRows<SigningRequestRow>((range) =>
    service
      .from('signing_requests')
      .select('id, company_id, created_by, created_via, document_id, document_sha256, title, message, annual_report_version_id, status, expires_at, completed_at, declined_at, cancelled_at, signed_document_id, evidence_document_id, created_at')
      .eq('status', 'open')
      .is('annual_report_version_id', null)
      .gt('expires_at', new Date(now).toISOString())
      .lte('expires_at', new Date(now + SIGNING_AUTO_REMIND_BEFORE_MS).toISOString())
      .order('expires_at', { ascending: true })
      .order('id', { ascending: true })
      .range(range.from, range.to),
  )
  const requests = windowRows.filter((r) => signingSwitchedOn(r.company_id))
  run.requests = requests.length
  if (requests.length === 0) return run

  const companyIds = [...new Set(requests.map((r) => r.company_id))]
  const { data: companies, error: companyError } = await service.from('companies').select('id, archived_at').in('id', companyIds)
  if (companyError) throw companyError
  const archived = new Set(((companies ?? []) as Array<{ id: string; archived_at: string | null }>).filter((c) => c.archived_at).map((c) => c.id))

  // Only signers who can be mailed, in batches of requests so no read is cut at the row cap.
  const signers: SigningSignerRow[] = []
  for (let i = 0; i < requests.length; i += AUTO_REMIND_REQUEST_BATCH) {
    const ids = requests.slice(i, i + AUTO_REMIND_REQUEST_BATCH).map((r) => r.id)
    signers.push(
      ...(await fetchAllRows<SigningSignerRow>((range) =>
        service
          .from('signing_request_signers')
          .select('id, company_id, signing_request_id, position, name, email, role_label, user_id, lock_kind, annual_report_signature_id, link_sent_at, last_reminded_at, first_opened_at, status, bankid_session_id, bankid_session_started_at, signed_at, bankid_given_name, bankid_surname, declined_at, decline_reason, last_error_code, created_at')
          .in('signing_request_id', ids)
          .eq('status', 'pending')
          .not('email', 'is', null)
          .order('id', { ascending: true })
          .range(range.from, range.to),
      )),
    )
  }

  for (const request of requests) {
    if (archived.has(request.company_id)) continue
    for (const signer of signers.filter((s) => s.signing_request_id === request.id)) {
      const due = autoReminderDue(
        {
          requestStatus: request.status,
          expiresAt: request.expires_at,
          createdAt: request.created_at,
          signerStatus: signer.status,
          email: signer.email,
          linkSentAt: signer.link_sent_at,
          lastRemindedAt: signer.last_reminded_at,
          sessionStartedAt: signer.bankid_session_id ? signer.bankid_session_started_at : null,
        },
        now,
      )
      if (!due) continue
      const signerLog = log.child({ companyId: request.company_id, signingRequestId: request.id, signerId: signer.id })
      try {
        const outcome = await sendSignerReminder(service, { request, signer, now, log: signerLog, mode: 'automatic' })
        if (outcome.ok && !outcome.dryRun && outcome.data.email_sent) run.reminded++
        else if (outcome.ok) run.notMailed++
        else signerLog.info('automatic reminder skipped', { code: outcome.code })
      } catch (err) {
        run.failed++
        signerLog.error('automatic signing reminder failed', err instanceof Error ? err : new Error(String(err)))
      }
    }
  }
  return run
}
