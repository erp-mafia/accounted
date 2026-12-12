import { NextResponse } from 'next/server'
import { z } from 'zod'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateBody } from '@/lib/api/validate'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { deletePayCodeMap, updatePayCodeMap } from '@/lib/salary/pay-import/code-maps'

/**
 * One saved code mapping (salary_pay_code_maps).
 *
 * PATCH { pay_type_id }: the pay type the code means, or null to leave the
 *       code's rows out of the next file.
 * DELETE: forget it; the next file with the code asks again.
 */
const UpdateSchema = z.object({ pay_type_id: z.string().uuid().nullable() }).strict()
const IdSchema = z.string().uuid()

type Params = { params: Promise<{ id: string }> }

export const PATCH = withRouteContext<Params>(
  'salary.pay-code-maps.update',
  async (request, { supabase, companyId, log, requestId }, { params }) => {
    const { id } = await params
    if (!IdSchema.safeParse(id).success) return errorResponseFromCode('PAY_CODE_MAP_NOT_FOUND', log, { requestId })
    const body = await validateBody(request, UpdateSchema)
    if (!body.success) return body.response
    const result = await updatePayCodeMap(supabase, { companyId, id, payTypeId: body.data.pay_type_id })
    if (!result.ok) return errorResponseFromCode(result.code, log, { requestId })
    return NextResponse.json({ data: result.data })
  },
  { requireWrite: true },
)

export const DELETE = withRouteContext<Params>(
  'salary.pay-code-maps.delete',
  async (_request, { supabase, companyId, log, requestId }, { params }) => {
    const { id } = await params
    if (!IdSchema.safeParse(id).success) return errorResponseFromCode('PAY_CODE_MAP_NOT_FOUND', log, { requestId })
    const result = await deletePayCodeMap(supabase, { companyId, id })
    if (!result.ok) return errorResponseFromCode(result.code, log, { requestId })
    return NextResponse.json({ data: result.data })
  },
  { requireWrite: true },
)
