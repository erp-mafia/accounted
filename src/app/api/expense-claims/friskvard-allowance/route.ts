import { NextResponse } from 'next/server'
import { z } from 'zod'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateQuery } from '@/lib/api/validate'
import { readFriskvardAllowance } from '@/lib/expenses/friskvard-allowance-read'

const QuerySchema = z.object({
  employee_id: z.string().uuid(),
  year: z.coerce.number().int().min(2000).max(2100),
})

/**
 * GET /api/expense-claims/friskvard-allowance?employee_id=&year=: the year's
 * friskvårdsbidrag limit and what the employee's registered utlägg on 7699
 * have used of it (lib/expenses/friskvard-allowance.ts). `data` is null for a
 * year without loaded figures.
 */
export const GET = withRouteContext('expense_claims.friskvard_allowance', async (request, { supabase, companyId }) => {
  const query = validateQuery(request, QuerySchema)
  if (!query.success) return query.response
  const allowance = await readFriskvardAllowance(supabase, companyId, {
    employeeId: query.data.employee_id,
    year: query.data.year,
  })
  return NextResponse.json({ data: allowance })
})
