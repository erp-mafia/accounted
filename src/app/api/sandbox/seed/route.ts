import crypto from 'crypto'
import type { SupabaseClient } from '@supabase/supabase-js'
import { requireAuth } from '@/lib/auth/require-auth'
import { NextResponse } from 'next/server'
import { createLogger } from '@/lib/logger'
import { checkRateLimit } from '@/lib/auth/rate-limit-http'
import { truncateIp } from '@/lib/api/v1/with-api-v1'
import { ensureSandboxAgentProfile } from '@/lib/sandbox/ensure-agent'
import { seedDemoCompany } from '@/lib/sandbox/seed/seed-company'

// Anonymous sign-in is enabled in all environments so visitors can try the
// product; a per-/24 cap on the seed endpoint keeps a single network from
// spinning up arbitrary sandbox companies. Idempotent for legit users, so 5/h
// covers retries; an attacker has to rotate /24s to scale abuse.
// The database lease outlives this function's maximum runtime.
export const maxDuration = 300

const RATE_LIMIT = { maxRequests: 5, windowMs: 60 * 60 * 1000 }

/** What the visitor's sandbox calls itself: the name claim_sandbox_seed gives the company row. */
const SANDBOX_COMPANY_NAME = 'Sandlådan Konsult'

/**
 * POST /api/sandbox/seed
 * Seeds demo data for an anonymous sandbox user.
 * Only callable by anonymous users (is_anonymous === true).
 */
export async function POST(request: Request) {
  // Per-request logger so seed-failure entries are correlatable in the SIEM.
  // Cannot reuse withRouteContext here: it requires an active company, but
  // the sandbox seed runs *before* a company exists for the user.
  const requestId = `req_${crypto.randomUUID()}`
  const log = createLogger('sandbox:seed', { requestId })

  const fwd = request.headers.get('x-forwarded-for')
  const rawIp = fwd ? fwd.split(',')[0]?.trim() : request.headers.get('x-real-ip') ?? undefined
  // Fall back to a shared 'unknown' bucket when the proxy doesn't surface a
  // client IP: keeps the limit enforced under a misconfigured deploy rather
  // than failing open. Truncated /24 elsewhere is the normal path.
  const ipIdentifier = truncateIp(rawIp || undefined) ?? 'unknown'
  if (rawIp && ipIdentifier === 'unknown') {
    log.warn('unparseable forwarded-for header on sandbox seed', { headerLength: rawIp.length })
  }

  const rl = await checkRateLimit({
    prefix: 'sandbox:seed',
    identifier: ipIdentifier,
    ...RATE_LIMIT,
  })
  if (!rl.ok) return rl.response!

  // Can't use withRouteContext (see above, no company yet), so call requireAuth
  // directly: the documented stopgap that still enforces MFA. A no-op for the
  // anonymous users this route serves (they have no second factor), but keeps
  // the route on the same auth path as the rest of the API.
  //
  // GDPR Art.32 compensating controls for this anonymous, low-auth write path:
  // (1) anonymous-only: authenticated users are rejected below (403); (2) the
  // /24 rate limit above (5/h); (3) all seeded data is synthetic demo content
  // (fabricated names, example.com emails, documentation-reserved org numbers),
  // not real personal data; (4) writes are scoped to the caller's own freshly
  // created sandbox company, RLS-isolated from every other tenant.
  const auth = await requireAuth()
  if (auth.error) return auth.error
  const { user, supabase } = auth

  if (!user.is_anonymous) {
    return NextResponse.json(
      { error: 'Sandbox is only available for anonymous users', requestId },
      { status: 403 },
    )
  }

  const startedAt = Date.now()
  const { data: attempt, error: claimError } = await supabase.rpc('claim_sandbox_seed')
  if (claimError || !attempt) {
    log.error('failed to claim sandbox seed', { error: claimError, userId: user.id })
    return NextResponse.json({ error: 'Failed to prepare sandbox', requestId }, { status: 500 })
  }
  if (attempt.status === 'busy') {
    return NextResponse.json(
      { error: 'Sandbox creation is already in progress', requestId },
      { status: 409, headers: { 'Retry-After': '5' } },
    )
  }
  const companyId = attempt.company_id as string
  if (attempt.status === 'complete') {
    try {
      await topUpSandboxAdditions(supabase, companyId)
      return NextResponse.json({ seeded: false, topped_up: true })
    } catch (err) {
      log.error('failed to top up sandbox additions', { error: err, userId: user.id, companyId })
      return NextResponse.json({ error: 'Failed to prepare sandbox', requestId }, { status: 500 })
    }
  }
  const attemptId = attempt.attempt_id as string

  try {
    const userId = user.id

    // 1. Update profile (auto-created by auth trigger)
    const { error: profileError } = await supabase
      .from('profiles')
      .update({ full_name: 'Demo Användare' })
      .eq('id', userId)
    if (profileError) throw profileError

    // 2-21. The demo books, shared with a byrå's test client (./seed-company).
    await seedDemoCompany({ supabase, companyId, userId, companyName: SANDBOX_COMPANY_NAME, log })

    const { data: completed, error: completionError } = await supabase.rpc('finish_sandbox_seed', {
      p_attempt_id: attemptId,
      p_success: true,
    })
    if (completionError || !completed) throw completionError ?? new Error('Sandbox seed claim was lost')
    log.info('sandbox seed completed', { companyId, attemptId, durationMs: Date.now() - startedAt })
    return NextResponse.json({ seeded: true })
  } catch (err) {
    // A late failure cannot downgrade a completed attempt after a lost response.
    const { error: failureError } = await supabase.rpc('finish_sandbox_seed', {
      p_attempt_id: attemptId,
      p_success: false,
    })
    if (failureError) log.error('failed to release sandbox seed', { error: failureError, companyId, attemptId })
    log.error('failed to seed sandbox data', { error: err, userId: user.id, companyId })
    return NextResponse.json(
      { error: 'Failed to seed sandbox data', requestId },
      { status: 500 }
    )
  }
}

/**
 * Idempotent top-up for sandboxes that pre-date the agent_profile addition
 * to the seed. Re-running the seed on those older sandboxes short-circuits
 * after the verified completion check above, so they never get the
 * agent_profile without this hook. Delegates to ensureSandboxAgentProfile
 * so the profile data stays in exactly one place.
 *
 * Deliberately NOT extended to the payroll and ledger-history additions: those
 * are one correlated dataset (a chart of accounts, a year of vouchers, a
 * roster, two runs and their verifikat) that cannot be half-applied coherently,
 * and a partial top-up would produce a booked lönekörning whose verifikat
 * numbering interleaves with vouchers that already exist. Sandboxes are deleted
 * after 24 hours, so the window where this matters closes on its own; a visitor
 * who wants the payroll demo starts a new sandbox.
 */
async function topUpSandboxAdditions(
  supabase: SupabaseClient,
  companyId: string,
): Promise<void> {
  await ensureSandboxAgentProfile(supabase, companyId)
}
