import { dbError } from '@/lib/errors/db-error'
import { z } from 'zod'
import { withRouteContext } from '@/lib/api/with-route-context'
import { bankBrowserOriginAllowed, bankBrowserRequest } from '@/lib/bank-browser/client'
import { HallonBundleSchema, registerHallonReceipts, type HallonClaimant } from '@/lib/expenses/hallon-receipts'
import { lastOwnerClaimantName, ownerFallbackName, type ClaimantHistoryRow } from '@/lib/expenses/payer'

const RegisterBody = z.object({
  /** The receipts the person approved in the review. */
  numbers: z.array(z.string().regex(/^\d{4,20}$/)).min(1).max(100),
  /** An employee paid (2820), or else the owner (2893 in an AB) under claimant_name. */
  employee_id: z.uuid().optional(),
  claimant_name: z.string().trim().max(200).optional(),
}).strict()

/**
 * POST /api/import/hallon/[id]/register: register the approved receipts the worker fetched for
 * this session as utlägg (expense claim + verifikat, receipt PDF as underlag), then close the
 * Hallon session.
 */
export const POST = withRouteContext<{ params: Promise<{ id: string }> }>('hallon.register', async (request, ctx, { params }) => {
  const { id } = await params
  if (!z.uuid().safeParse(id).success) return Response.json({ error: 'INVALID_ID' }, { status: 400 })
  if (!bankBrowserOriginAllowed(request)) return Response.json({ error: 'ORIGIN_REFUSED' }, { status: 403 })
  const body = RegisterBody.safeParse(await request.json().catch(() => null))
  if (!body.success) return Response.json({ error: 'INVALID_BODY' }, { status: 400 })

  let claimant: HallonClaimant
  if (body.data.employee_id) {
    claimant = { employee_id: body.data.employee_id }
  } else {
    // The owner's name as the company's own claims already carry it, so one person stays one
    // payout ("Ägare" beside "Anna Andersson" split the owner in two).
    let name = body.data.claimant_name ?? ''
    if (!name) {
      const { data: claims, error: claimsError } = await ctx.supabase.from('expense_claims').select('employee_id, claimant_name, created_at')
        .eq('company_id', ctx.companyId).is('employee_id', null).order('created_at', { ascending: false }).limit(50)
      if (claimsError) throw dbError(claimsError, 'Hallon claimant history')
      name = lastOwnerClaimantName((claims ?? []) as ClaimantHistoryRow[]) ?? ''
    }
    if (!name) {
      const { data: company, error: companyError } = await ctx.supabase.from('companies').select('entity_type').eq('id', ctx.companyId).single()
      if (companyError) throw dbError(companyError, 'Hallon company')
      name = ownerFallbackName((company as { entity_type?: string } | null)?.entity_type)
    }
    claimant = { claimant_name: name }
  }

  const file = await bankBrowserRequest(ctx.companyId, ctx.user.id, `/sessions/${id}/file`)
  if (!file.ok) return file
  const bundle = HallonBundleSchema.safeParse(await file.json().catch(() => null))
  if (!bundle.success) return Response.json({ error: 'INVALID_BUNDLE' }, { status: 502 })

  const results = await registerHallonReceipts({ supabase: ctx.supabase, companyId: ctx.companyId, userId: ctx.user.id, log: ctx.log },
    bundle.data, claimant, body.data.numbers)
  await bankBrowserRequest(ctx.companyId, ctx.user.id, `/sessions/${id}`, 'DELETE').catch(error => { ctx.log.warn('Registered Hallon session cleanup failed; worker TTL will close it', { error }); return null })
  return Response.json({ data: results }, { headers: { 'Cache-Control': 'no-store' } })
}, { requireWrite: true })
