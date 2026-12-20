import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { loadTransactionUnderlag } from '@/lib/transactions/transaction-underlag'

/**
 * GET /api/transactions/[id]/underlag
 *
 * The underlag a transaction has, from either door: the document pinned to
 * the row (transactions.document_id) or the inbox item the matcher paired
 * with it (invoice_inbox_items.matched_transaction_id). Returns the document
 * to show, where it came from, and the facts read off it (supplier, date,
 * totals, moms), so the review and the drawer can put the receipt next to
 * the booking and use its moms. The facts are the inbox item's reading, or,
 * for a document that never went through the inbox (attached from the
 * drawer), the document's own extraction. The row itself (date, text,
 * amount) comes with it, for the review of a samlingsverifikat, which holds
 * only the ids of its rows.
 */
export const GET = withRouteContext<{ params: Promise<{ id: string }> }>(
  'transaction.underlag.get',
  async (_request, { supabase, companyId, log, requestId }, { params }) => {
    const { id } = await params

    const data = await loadTransactionUnderlag(supabase, companyId, id)
    if (!data) return errorResponseFromCode('TX_CATEGORIZE_TX_NOT_FOUND', log, { requestId })
    return NextResponse.json({ data })
  },
)
