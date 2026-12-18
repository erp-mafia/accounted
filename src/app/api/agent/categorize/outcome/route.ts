import { NextResponse } from 'next/server'
import { z } from 'zod'
import { requireAuth } from '@/lib/auth/require-auth'
import { getActiveCompanyId } from '@/lib/company/context'
import { isInvoicerRole } from '@/lib/auth/invoicer-role'
import { guardSandbox } from '@/lib/sandbox/guard'
import { isPoolingOn } from '@/lib/legal/data-choices-store'
import { createServiceClient } from '@/lib/supabase/server'

/**
 * POST /api/agent/categorize/outcome: log one calibration sample.
 *
 * Called (fire-and-forget) after a user books an AI proposal: it records the
 * confidence the model reported and whether the proposed account was the one
 * actually booked. That corpus is what lib/agent/categorize/calibration.ts
 * later fits an isotonic calibrator on, so "säker" can be made to mean ~right.
 *
 * Telemetry only: it never posts anything and is gated on auth + membership.
 * Sandbox bookings run on seed data, so they are silently skipped (a 204) to
 * keep the corpus clean.
 *
 * The row that lands is anonymous: no company_id, no amount, no free text,
 * just the model's score, the two BAS account numbers and whether they
 * matched. company_id used to be stored and used to gate collection on a
 * per-company consent flag; since the fit job reads only confidence and
 * was_correct, dropping the identifier removed the reason for the gate
 * (20260922173222). company_id is still resolved here because membership and
 * the sandbox skip are checked against it; it is simply never written.
 *
 * The checks bind only this route, so the row is written with the service
 * role: no session may write the corpus (20261207090100), or any signed-in
 * user could add samples past them through the Data API.
 */

const Schema = z.object({
  company_id: z.string().uuid().optional(),
  confidence: z.number().min(0).max(1),
  proposed_account: z.string().max(20).nullable().optional(),
  booked_account: z.string().min(1).max(20),
  agreement: z.number().min(0).max(1).nullable().optional(),
  model_confidence: z.enum(['high', 'medium', 'low']).nullable().optional(),
  source: z.string().max(40).nullable().optional(),
})

const noContent = () => new Response(null, { status: 204 })

export async function POST(request: Request): Promise<Response> {
  const { user, supabase, error } = await requireAuth()
  if (error) return error

  let body: unknown
  try {
    body = await request.json()
  } catch {
    // A body that cannot be read as JSON is the caller's error: answered as a 400.
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 })
  }
  const parsed = Schema.safeParse(body)
  if (!parsed.success) return NextResponse.json({ error: 'Invalid body' }, { status: 400 })

  const companyId = parsed.data.company_id ?? (await getActiveCompanyId(supabase, user.id))
  if (!companyId) return noContent()

  const { data: membership } = await supabase
    .from('company_members')
    .select('user_id, role')
    .eq('company_id', companyId)
    .eq('user_id', user.id)
    .maybeSingle()
  if (!membership) return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  // The invoicing-only role (lib/auth/invoicer-role.ts) adds nothing to the
  // booking calibration corpus: it books nothing.
  if (isInvoicerRole(membership.role)) return NextResponse.json({ error: 'Forbidden' }, { status: 403 })

  // Sandbox bookings are seed data: don't pollute the calibration corpus.
  const blocked = await guardSandbox(supabase, companyId)
  if (blocked) return noContent()

  // The corpus is pooled across companies: a company that opted out of
  // pooling (Inställningar → Datadelning och AI) adds nothing to it.
  if (!(await isPoolingOn(supabase, companyId))) return noContent()

  const proposed = parsed.data.proposed_account ?? null

  // Best-effort: a failed telemetry insert must never surface to the user.
  try {
    await createServiceClient().from('categorize_calibration_samples').insert({
      confidence: parsed.data.confidence,
      agreement: parsed.data.agreement ?? null,
      model_confidence: parsed.data.model_confidence ?? null,
      source: parsed.data.source ?? null,
      proposed_account: proposed,
      booked_account: parsed.data.booked_account,
      was_correct: proposed !== null && proposed === parsed.data.booked_account,
    })
  } catch {
    // swallow
  }

  return noContent()
}
