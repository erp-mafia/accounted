/**
 * The person who sent a document for signing hears how it goes without
 * having to look: a mail when one signer signs while others still have to,
 * and when a signer declines (the request closes for everyone). The last
 * signature sends the signed copy instead (./seal.ts), so this never says
 * "klart".
 *
 * Not mailed: a signer who is the sender themselves (they know; picked as
 * a member or with their own address typed), a sender who is no longer among
 * the members that get the company's mail (resolveMemberEmail), and the
 * board's årsredovisning, which is followed in the app's own step. Best
 * effort throughout: a failure is logged and never reaches the signer.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { getBaseUrlForCompany } from '@/lib/email/brand-sender'
import { sendSigningProgressMail } from '@/lib/email/send-signing-progress'
import type { SigningProgressSigner } from '@/lib/email/signing-progress-templates'
import type { Logger } from '@/lib/logger'
import { resolveMemberEmail } from '@/lib/notifications/member-email'
import { describeRequester } from './requests'
import type { SigningRequestRow, SigningSignerRow } from './types'

export async function notifySenderOfProgress(input: {
  service: SupabaseClient
  kind: 'signed' | 'declined'
  request: SigningRequestRow
  signer: Pick<SigningSignerRow, 'id' | 'name' | 'user_id' | 'email'>
  reason?: string | null
  log: Logger
}): Promise<void> {
  const { service, kind, request, signer, log } = input
  if (request.annual_report_version_id) return
  if (signer.user_id && signer.user_id === request.created_by) return
  try {
    const [to, sender, baseUrl, { data, error }] = await Promise.all([
      resolveMemberEmail(service, request.company_id, request.created_by),
      describeRequester(service, request.company_id, request.created_by),
      getBaseUrlForCompany(request.company_id),
      service.from('signing_request_signers').select('id, name, role_label, status, signed_at').eq('signing_request_id', request.id).order('position'),
    ])
    if (error) throw error
    if (!to) return
    // The sender typed their own address instead of picking themselves: still themselves.
    if (signer.email && signer.email.trim().toLowerCase() === to.toLowerCase()) return
    const rows = (data ?? []) as Array<{ id: string; name: string; role_label: string | null; status: SigningProgressSigner['status']; signed_at: string | null }>
    await sendSigningProgressMail({
      kind,
      companyId: request.company_id,
      to,
      data: {
        companyName: sender.companyName,
        title: request.title,
        signerName: signer.name,
        // The row just written may not be read back yet: this signer's status is the one that happened.
        signers: rows.map((r) => ({ name: r.name, role: r.role_label, status: r.id === signer.id ? (kind === 'signed' ? 'signed' : 'declined') : r.status, signedAt: r.signed_at })),
        expiresAt: request.expires_at,
        reason: input.reason ?? null,
        requestsUrl: `${baseUrl.replace(/\/$/, '')}/arkiv/signeringar`,
      },
      log,
    })
  } catch (err) {
    log.error('signing progress mail to the sender failed', err instanceof Error ? err : new Error(String(err)), { signingRequestId: request.id, kind })
  }
}
