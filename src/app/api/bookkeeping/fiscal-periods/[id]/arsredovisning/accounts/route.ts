import { NextResponse } from 'next/server'
import type { SupabaseClient } from '@supabase/supabase-js'
import { withRouteContext } from '@/lib/api/with-route-context'
import { errorResponse, errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { dbError } from '@/lib/errors/db-error'
import { loadAnnualReportRowAccounts } from '@/lib/bokslut/arsredovisning/flow/load-row-accounts'

/**
 * GET: the accounts behind each post of the årsredovisning's
 * resultaträkning and balansräkning, aligned with the rows the report
 * prints (flow/row-accounts.ts). Read-only, for the nine-step flow's
 * "Konton bakom posten" drawer; the document itself never carries accounts.
 */

async function ownsPeriod(supabase: SupabaseClient, companyId: string, fiscalPeriodId: string): Promise<boolean> {
  const { data, error } = await supabase
    .from('fiscal_periods')
    .select('id')
    .eq('id', fiscalPeriodId)
    .eq('company_id', companyId)
    .maybeSingle()
  // An unread period is a failure, not a period that is not there.
  if (error) throw dbError(error, 'Fiscal period')
  return Boolean(data)
}

export const GET = withRouteContext(
  'period.arsredovisning_accounts',
  async (_request, ctx, { params }: { params: Promise<{ id: string }> }) => {
    const { id } = await params
    const { supabase, companyId, log, requestId } = ctx
    try {
      if (!(await ownsPeriod(supabase, companyId, id))) {
        return errorResponseFromCode('PERIOD_NOT_FOUND', log, { requestId })
      }
      const data = await loadAnnualReportRowAccounts(supabase, companyId, id)
      return NextResponse.json({ data })
    } catch (err) {
      return errorResponse(err, log, { requestId })
    }
  },
  { uuidParams: { id: 'PERIOD_NOT_FOUND' } },
)
