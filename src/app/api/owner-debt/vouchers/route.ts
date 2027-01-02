import { NextResponse } from 'next/server'
import { z } from 'zod'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateBody } from '@/lib/api/validate'
import { isSaneDateString } from '@/lib/invariants/iso-date'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { createOwnerDebtVoucher } from '@/lib/owner-debt/book'

const Body = z
  .object({
    date: z.string().refine(isSaneDateString, 'Datum måste vara ÅÅÅÅ-MM-DD'),
  })
  .strict()

/**
 * POST /api/owner-debt/vouchers: books the kontoförd ränta through `date`
 * (the salary run's payment date), computed here from the ledger, with the
 * computation attached as underlag. 409 when there is nothing to book.
 */
export const POST = withRouteContext(
  'owner_debt.voucher_create',
  async (request, ctx) => {
    const validation = await validateBody(request, Body)
    if (!validation.success) return validation.response
    const outcome = await createOwnerDebtVoucher(
      { supabase: ctx.supabase, companyId: ctx.companyId, userId: ctx.user.id, log: ctx.log },
      { ...validation.data, today: todayIsoStockholm() },
    )
    if (!outcome.ok) return NextResponse.json({ error: { code: outcome.code, message: outcome.message } }, { status: outcome.code === 'NO_OPEN_FISCAL_PERIOD' ? 422 : 409 })
    return NextResponse.json({ data: outcome }, { status: 201 })
  },
  { requireWrite: true },
)
