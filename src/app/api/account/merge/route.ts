import { NextResponse } from 'next/server'
import { z } from 'zod'
import { requireAuth } from '@/lib/auth/require-auth'
import { createServiceClient } from '@/lib/supabase/server'
import { validateBody } from '@/lib/api/validate'
import { createLogger } from '@/lib/logger'
import { SECOND_STEP_REQUIRED } from '@/lib/auth/second-step'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { BrandLookupFailedError, resolveRequestAppOrigin } from '@/lib/domains/trusted-app-origin'
import {
  accountMergeLinkExpiry,
  accountMergeRefusalCode,
  generateAccountMergeToken,
} from '@/lib/auth/account-merge'
import { ACCOUNT_MERGE_PAGE } from '@/lib/auth/account-merge-link'
import { getEmailService } from '@/lib/email/service'
import {
  generateAccountMergeEmailHtml,
  generateAccountMergeEmailSubject,
  generateAccountMergeEmailText,
} from '@/lib/email/account-merge-templates'

const log = createLogger('api/account/merge')

const MergeRequestSchema = z.object({
  email: z.string().trim().toLowerCase().max(320).pipe(z.string().email()),
})

/**
 * POST /api/account/merge
 *
 * Asks to merge the login that has `email` into the signed-in one: stores a
 * request (create_account_merge_request, migration *_account_merge.sql) and
 * mails a one-time link to that address. Opening the link in this same
 * session (/account/merge/<token>, then POST /api/account/merge/confirm) is
 * what proves the same person holds both logins. Nothing changes here.
 *
 * The answer tells nothing about the other login before that proof: whether
 * it has a second factor, BankID or a service account is said on the page the
 * link opens. An address no login has is answered like a sent link, and
 * nothing is mailed. Only the caller's own address and asking too often are
 * refused here.
 *
 * Not wrapped in withRouteContext: a login is not a company. requireAuth()
 * enforces the second step (AAL2) where the account has one; its refusal is
 * answered as AUTH_SECOND_STEP_REQUIRED, which the form takes to /mfa/verify
 * and back (lib/auth/second-step.ts).
 */
export async function POST(request: Request) {
  const { user, error: authError } = await requireAuth()
  if (authError) {
    return authError.status === 403 ? errorResponseFromCode(SECOND_STEP_REQUIRED, log) : authError
  }

  const result = await validateBody(request, MergeRequestSchema)
  if (!result.success) return result.response
  const { email } = result.data

  if (!user.email) {
    // The mail names the login that asks; one without an address cannot ask.
    return errorResponseFromCode('ACCOUNT_MERGE_FAILED', log, { status: 400, reason: 'signed-in login has no address' })
  }

  // The link must point at a trusted origin, never at the request's own host
  // header. Read before anything is stored, so a refusal leaves nothing behind.
  let origin: string
  try {
    origin = await resolveRequestAppOrigin(request)
  } catch (err) {
    if (!(err instanceof BrandLookupFailedError)) throw err
    return errorResponseFromCode('ACCOUNT_MERGE_MAIL_FAILED', log, { status: 503, reason: 'brand lookup failed' })
  }

  const { token, hash } = generateAccountMergeToken()
  const service = createServiceClient()
  const { data, error } = await service.rpc('create_account_merge_request', {
    p_into: user.id,
    p_email: email,
    p_token_hash: hash,
    p_expires_at: accountMergeLinkExpiry().toISOString(),
  })
  if (error) {
    log.error('account merge request failed', { userId: user.id, code: error.code, detail: error.message })
    return errorResponseFromCode('ACCOUNT_MERGE_FAILED', log)
  }

  const answer = (data ?? {}) as { status?: string; request_id?: string; from_email?: string }
  if (answer.status === 'no_account') {
    return NextResponse.json({ data: { sent: true, email } })
  }
  if (answer.status !== 'created' || !answer.request_id || !answer.from_email) {
    return errorResponseFromCode(accountMergeRefusalCode(answer.status) ?? 'ACCOUNT_MERGE_FAILED', log)
  }

  const mail = { intoEmail: user.email, fromEmail: answer.from_email, mergeUrl: `${origin}${ACCOUNT_MERGE_PAGE}/${token}` }
  let sent = false
  const emailService = await getEmailService()
  if (emailService.isConfigured()) {
    const sendResult = await emailService.sendEmail({
      to: answer.from_email,
      subject: generateAccountMergeEmailSubject(mail),
      html: generateAccountMergeEmailHtml(mail),
      text: generateAccountMergeEmailText(mail),
    })
    sent = sendResult.success
    if (!sent) log.error('account merge mail failed', new Error(sendResult.error ?? 'unknown'), { userId: user.id })
  } else {
    log.warn('email service not configured: account merge mail skipped', { userId: user.id })
  }

  if (!sent) {
    // A link that went nowhere must not count against the next attempt.
    const { error: dropError } = await service.from('account_merges').delete().eq('id', answer.request_id)
    if (dropError) log.warn('unsent account merge request not removed', { userId: user.id, code: dropError.code })
    return errorResponseFromCode('ACCOUNT_MERGE_MAIL_FAILED', log)
  }

  log.info('account merge link sent', { userId: user.id })
  return NextResponse.json({ data: { sent: true, email: answer.from_email } })
}
