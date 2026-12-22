import { NextResponse } from 'next/server'
import { z } from 'zod'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateBody } from '@/lib/api/validate'
import { connectFetchAccount } from '@/lib/cash-accounts/manage'
import { sessionFailureResponse } from '@/lib/operations/session'
import { UUID_RE } from '@/lib/invariants/uuid'
import { FETCH_BANK_IDS, type FetchBank } from '@/lib/cash-accounts/fetch-banks'

const ConnectSchema = z.object({
  bank: z.enum(FETCH_BANK_IDS as [FetchBank, ...FetchBank[]]),
  account_number: z.string().regex(/^[\d\s-]{4,20}$/).optional(),
  clearing_number: z.string().regex(/^\d{4,5}$/).optional(),
  external_reference: z.string().regex(/^\d{4,25}$/).optional(),
  bankgiro: z.string().regex(/^\d{3,4}-\d{4}$/).optional(),
}).strict()

/**
 * POST /api/cash-accounts/[id]/connect: "Koppla" an existing bank account to Avanza or
 * Northmill (connectFetchAccount). New accounts are added through the add dialog. Owner/admin.
 */
export const POST = withRouteContext<{ params: Promise<{ id: string }> }>(
  'cash_accounts.connect_fetch',
  async (request, { supabase, companyId, log, requestId, user }, { params }) => {
    const { id } = await params
    if (!UUID_RE.test(id)) return sessionFailureResponse({ ok: false, code: 'CASH_ACCOUNT_NOT_FOUND' }, log, requestId)
    const body = await validateBody(request, ConnectSchema)
    if (!body.success) return body.response
    const outcome = await connectFetchAccount({ supabase, companyId, userId: user.id, log }, id, body.data)
    if (!outcome.ok) return sessionFailureResponse(outcome, log, requestId)
    if (outcome.dryRun) return NextResponse.json({ data: outcome.preview })
    return NextResponse.json({ data: outcome.data })
  },
  { requireWrite: true },
)
