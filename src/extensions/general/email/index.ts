import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { Extension, ExtensionContext } from '@/lib/extensions/types'
import { registerEmailService } from '@/lib/email/service'
import { createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { createLogger } from '@/lib/logger'
import { toError } from '@/lib/errors/to-error'
import { CAPABILITY } from '@/lib/entitlements/keys'
import { hasCapability, requireCapability } from '@/lib/entitlements/has-capability'
import { isSandboxCompany } from '@/lib/sandbox/guard'
import { createEmailService } from './lib/email-provider'
import {
  ResendDeliverySignatureError,
  isDeliveryWebhookConfigured,
  toDeliveryReport,
  verifyDeliveryWebhook,
} from './lib/delivery-webhook'
import {
  applyDeliveryReport,
  type AppliedDeliveryReport,
  type ProviderDeliveryReport,
} from '@/lib/email/delivery-reports'
import {
  annotateUnmatchedReportDetail,
  isDestructiveDeliveryStatus,
  unmatchedReportRecipients,
} from '@/lib/invoices/delivery-recipient-statuses'
import {
  applySendingDomainStatusFromWebhook,
  checkSendingDomainVerification,
  claimSendingDomain,
  getSendingDomain,
  removeSendingDomain,
  updateSendingDomainSettings,
} from './lib/sending-domains'

// Register the implementation for this deployment immediately when the
// extension is loaded: Resend (hosted default) or SMTP (EMAIL_PROVIDER=smtp,
// the sovereign self-host path). See lib/email-provider.ts for precedence.
registerEmailService(createEmailService())

const log = createLogger('email-delivery-webhook')

// Claim body for POST /sending-domain. Length-capped only: real validation
// (punycode, hostname shape, blocklist) lives in the sending-domains module.
const ClaimSendingDomainSchema = z.object({
  domain: z.string().trim().min(1).max(255),
})

const PatchSendingDomainSchema = z
  .object({
    sender_local_part: z.string().trim().min(1).max(64).optional(),
    sender_name: z.string().trim().max(120).nullable().optional(),
    enabled: z.boolean().optional(),
  })
  .strict()

/**
 * A bounce can name an address outside the send: a forward target the
 * customer never told us about, or no address at all. The RPC then records
 * the delivery-level outcome but flips no recipient, and the row reads
 * "bounced" over a list of delivered recipients. Read the send's addresses
 * once and say who the report was for, domain only. A failed read keeps the
 * plain detail: this is a diagnostic, never a reason to make the provider
 * retry.
 */
async function detailWithUnmatchedRecipients(
  service: SupabaseClient,
  report: ProviderDeliveryReport,
): Promise<string | null> {
  if (!isDestructiveDeliveryStatus(report.status)) return report.detail

  const { data, error } = await service
    .from('invoice_deliveries')
    .select('to_addresses, cc_addresses, bcc_addresses')
    .eq('provider', 'resend')
    .eq('provider_message_id', report.providerMessageId)
    .maybeSingle()

  if (error) {
    log.warn('could not read delivery recipients for a provider report', {
      status: report.status,
      error: error.message,
    })
    return report.detail
  }
  if (!data) return report.detail

  const row = data as {
    to_addresses: string[] | null
    cc_addresses: string[] | null
    bcc_addresses: string[] | null
  }
  const unmatched = unmatchedReportRecipients(
    {
      to_addresses: row.to_addresses ?? [],
      cc_addresses: row.cc_addresses ?? [],
      bcc_addresses: row.bcc_addresses ?? [],
    },
    report.recipients,
  )
  return annotateUnmatchedReportDetail(report.status, report.detail, report.recipients, unmatched)
}

async function isCompanyAdmin(
  supabase: SupabaseClient,
  userId: string,
  companyId: string,
): Promise<boolean> {
  const { data } = await supabase
    .from('company_members')
    .select('role')
    .eq('company_id', companyId)
    .eq('user_id', userId)
    .maybeSingle()
  const role = (data as { role?: string } | null)?.role
  return role === 'owner' || role === 'admin'
}

/**
 * Shared preamble for the sending-domain writes: auth context, the opt-in
 * capability grant (403 capability_blocked when missing; the read answers
 * `available: false` instead), and for writes the owner/admin role plus the sandbox
 * block (anonymous demo accounts must not register domains in our Resend
 * account). Returns the response to send, or null to proceed.
 */
async function guardSendingDomainRoute(
  ctx: ExtensionContext,
  opts: { write: boolean },
): Promise<NextResponse | null> {
  const blocked = await requireCapability(ctx.supabase, ctx.companyId, CAPABILITY.custom_sender_domain)
  if (blocked) return blocked
  if (!opts.write) return null
  if (!(await isCompanyAdmin(ctx.supabase, ctx.userId, ctx.companyId))) {
    return NextResponse.json({ error: 'Behörighet saknas.' }, { status: 403 })
  }
  if (await isSandboxCompany(ctx.supabase, ctx.companyId)) {
    return NextResponse.json({ error: 'Egen avsändardomän är inte tillgänglig i testmiljön.' }, { status: 403 })
  }
  return null
}

/**
 * A refused sending-domain request: the helper's Swedish sentence, plus its
 * structured-errors `code` when it has one (a provider failure, crm#1288), so
 * the page and agents can tell an outage at the provider from a mistake.
 */
function sendingDomainRefusal(result: { status: number; error: string; code?: string }): NextResponse {
  return NextResponse.json(
    { error: result.error, ...(result.code ? { code: result.code } : {}) },
    { status: result.status },
  )
}

export const emailExtension: Extension = {
  id: 'email',
  name: 'E-post',
  version: '1.0.0',

  apiRoutes: [
    // ── Company sending domain: read current state ───────────
    {
      method: 'GET',
      path: '/sending-domain',
      handler: async (_request: Request, ctx: ExtensionContext) => {
        // The settings page asks this on every visit to learn whether to
        // show the section at all, and the grant is opt-in, so "no" is the
        // answer for nearly every company. It is a 200 that says so, not a
        // refusal: the 403 it used to be was 106 failed requests a week
        // (2026-11) for a page that had done nothing wrong. The writes below
        // still refuse without the grant.
        if (!(await hasCapability(ctx.supabase, ctx.companyId, CAPABILITY.custom_sender_domain))) {
          return NextResponse.json({ data: null, available: false })
        }
        try {
          // null when the company has no sending domain: the UI renders the
          // claim form in that case.
          const row = await getSendingDomain(ctx.supabase, ctx.companyId)
          return NextResponse.json({ data: row })
        } catch (err) {
          ctx.log.error('sending domain read failed', toError(err))
          return NextResponse.json(
            { error: err instanceof Error ? err.message : 'Failed to load sending domain' },
            { status: 500 },
          )
        }
      },
    },

    // ── Company sending domain: claim (owner/admin only) ─────
    {
      method: 'POST',
      path: '/sending-domain',
      handler: async (request: Request, ctx: ExtensionContext) => {
        const denied = await guardSendingDomainRoute(ctx, { write: true })
        if (denied) return denied

        let body: z.infer<typeof ClaimSendingDomainSchema>
        try {
          body = ClaimSendingDomainSchema.parse(await request.json())
        } catch (err) {
          return NextResponse.json(
            { error: err instanceof Error ? err.message : 'Invalid request body' },
            { status: 400 },
          )
        }

        // Verification state is service-role only (tenant guard trigger);
        // the user client still does the insert, so RLS proves membership.
        const result = await claimSendingDomain(
          ctx.supabase,
          createServiceClientNoCookies(),
          ctx.companyId,
          body.domain,
        )
        if (!result.ok) return sendingDomainRefusal(result)
        return NextResponse.json({ data: result.data })
      },
    },

    // ── Company sending domain: re-check verification ────────
    {
      method: 'POST',
      path: '/sending-domain/verify',
      handler: async (_request: Request, ctx: ExtensionContext) => {
        const denied = await guardSendingDomainRoute(ctx, { write: true })
        if (denied) return denied

        const result = await checkSendingDomainVerification(
          ctx.supabase,
          createServiceClientNoCookies(),
          ctx.companyId,
        )
        if (!result.ok) return sendingDomainRefusal(result)
        return NextResponse.json({ data: result.data })
      },
    },

    // ── Company sending domain: sender address/name, pause ───
    {
      method: 'PATCH',
      path: '/sending-domain',
      handler: async (request: Request, ctx: ExtensionContext) => {
        const denied = await guardSendingDomainRoute(ctx, { write: true })
        if (denied) return denied

        let body: z.infer<typeof PatchSendingDomainSchema>
        try {
          body = PatchSendingDomainSchema.parse(await request.json())
        } catch (err) {
          return NextResponse.json(
            { error: err instanceof Error ? err.message : 'Invalid request body' },
            { status: 400 },
          )
        }

        const result = await updateSendingDomainSettings(ctx.supabase, ctx.companyId, body)
        if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.status })
        return NextResponse.json({ data: result.data })
      },
    },

    // ── Company sending domain: remove (owner/admin only) ────
    {
      method: 'DELETE',
      path: '/sending-domain',
      handler: async (_request: Request, ctx: ExtensionContext) => {
        const denied = await guardSendingDomainRoute(ctx, { write: true })
        if (denied) return denied

        const result = await removeSendingDomain(ctx.supabase, ctx.companyId)
        if (!result.ok) return sendingDomainRefusal(result)
        return NextResponse.json({ data: result.data })
      },
    },

    // ── Resend delivery webhook (Svix-signed, no user auth) ──
    // Reports whether a sent invoice email actually arrived. Resend pushes
    // every event for the account to this endpoint, including mail that is not
    // a tracked invoice delivery: unmatched reports are acknowledged and
    // dropped so they are not retried forever.
    {
      method: 'POST',
      path: '/delivery-status',
      skipAuth: true,
      handler: async (request: Request) => {
        if (!isDeliveryWebhookConfigured()) {
          log.error('RESEND_DELIVERY_WEBHOOK_SECRET is not configured', undefined)
          return NextResponse.json({ error: 'Delivery webhook not configured' }, { status: 503 })
        }

        const rawBody = await request.text()

        let event
        try {
          event = verifyDeliveryWebhook(rawBody, request.headers)
        } catch (err) {
          if (err instanceof ResendDeliverySignatureError) {
            return NextResponse.json({ error: 'Invalid signature' }, { status: 401 })
          }
          log.error('delivery webhook verification failed', err)
          return NextResponse.json({ error: 'Verification failed' }, { status: 500 })
        }

        // Resend pushes domain.* lifecycle events to the same endpoint. Apply
        // domain.updated to company sending-domain rows so verification flips
        // without the user pressing "Kontrollera igen" (requires the event
        // type to be subscribed on the Resend webhook; harmless when it isn't).
        if (event.type === 'domain.updated') {
          const outcome = await applySendingDomainStatusFromWebhook(createServiceClientNoCookies(), {
            id: event.data.id,
            status: event.data.status,
            records: event.data.records,
          })
          // A database error must not be acknowledged: Svix retries non-2xx
          // with backoff, which is exactly the recovery wanted for a
          // transient failure (same rule as the delivery status below).
          if (outcome === 'error') {
            log.error('failed to apply domain status', undefined, { domainId: event.data.id })
            return NextResponse.json({ error: 'Failed to record domain status' }, { status: 500 })
          }
          return NextResponse.json({
            data: { applied: outcome === 'applied', reason: outcome === 'no_match' ? 'no_matching_domain' : undefined },
          })
        }

        const report = toDeliveryReport(event)
        if (!report) {
          return NextResponse.json({ data: { applied: false, reason: 'ignored_event' } })
        }

        const service = createServiceClientNoCookies()
        const detail = await detailWithUnmatchedRecipients(service, report)

        // The invoice delivery, the reminder or the payslip that carries the message id
        // (lib/email/delivery-reports.ts, provider-neutral).
        let applied: AppliedDeliveryReport
        try {
          applied = await applyDeliveryReport(service, 'resend', report, detail)
        } catch (error) {
          // A failed apply must not be acknowledged: Svix retries non-2xx
          // with backoff, which is exactly the recovery wanted for a
          // transient database error.
          log.error('failed to apply delivery status', error, { status: report.status })
          return NextResponse.json({ error: 'Failed to record delivery status' }, { status: 500 })
        }

        if (applied.applied === null) {
          return NextResponse.json({ data: { applied: false, reason: 'no_matching_delivery' } })
        }

        log.info('delivery status applied', { target: applied.applied, id: applied.id, status: report.status })
        return NextResponse.json({ data: { applied: true } })
      },
    },
  ],
}
