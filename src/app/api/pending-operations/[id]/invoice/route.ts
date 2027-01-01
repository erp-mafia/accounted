import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { loadProposalInvoice } from '@/lib/pending-operations/proposal-invoice'

/**
 * GET /api/pending-operations/[id]/invoice: the supplier invoice a waiting
 * proposal registers or attests, as the attest view shows one, and whether
 * the caller may attest it in the same press (lib/pending-operations/
 * proposal-invoice.ts). `data` is null for a proposal about no such invoice.
 * Reads only, and never cached: the supplier's earlier invoices, the bank rows
 * and the attest policy are as they are now.
 */
export const GET = withRouteContext<{ params: Promise<{ id: string }> }>(
  'pending_operation.invoice',
  async (_request, ctx, { params }) => {
    const { id } = await params
    const { data: op, error } = await ctx.supabase
      .from('pending_operations')
      .select('id, operation_type, status, params')
      .eq('id', id)
      .eq('company_id', ctx.companyId)
      .maybeSingle()
    if (error) throw error
    if (!op) return errorResponseFromCode('PENDING_OPERATION_NOT_FOUND', ctx.log, { requestId: ctx.requestId })
    if (op.status !== 'pending') return errorResponseFromCode('PENDING_OPERATION_NOT_PENDING', ctx.log, { requestId: ctx.requestId })
    const data = await loadProposalInvoice({ supabase: ctx.supabase, companyId: ctx.companyId, userId: ctx.user.id, log: ctx.log }, op)
    return NextResponse.json({ data }, { headers: { 'Cache-Control': 'no-store' } })
  },
  { uuidParams: { id: 'PENDING_OPERATION_NOT_FOUND' } },
)
