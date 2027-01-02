import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { isSaneDateString } from '@/lib/invariants/iso-date'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { readOwnerDebtSettings, defaultOwnerDebtSettings } from '@/lib/owner-debt/settings'
import { loadOwnerDebtStatement } from '@/lib/owner-debt/statement'
import { renderOwnerDebtStatementPdf } from '@/lib/owner-debt/statement-pdf'

/**
 * GET /api/owner-debt/statement?through=YYYY-MM-DD&from=YYYY-MM-DD: the
 * skuldspecifikation as a PDF. `through` defaults to today, `from` to the
 * first day of its year. Books nothing.
 */
export const GET = withRouteContext('owner_debt.statement', async (request, ctx) => {
  const today = todayIsoStockholm()
  const params = new URL(request.url).searchParams
  const through = params.get('through') || today
  const from = params.get('from') || `${through.slice(0, 4)}-01-01`
  if (!isSaneDateString(through) || !isSaneDateString(from) || from > through) {
    return errorResponseFromCode('VALIDATION_ERROR', ctx.log, { requestId: ctx.requestId })
  }
  const settings = (await readOwnerDebtSettings(ctx.supabase, ctx.companyId)) ?? defaultOwnerDebtSettings(today)
  const company = await ctx.supabase.from('company_settings').select('company_name, org_number').eq('company_id', ctx.companyId).maybeSingle()
  if (company.error) throw new Error(company.error.message)

  const statement = await loadOwnerDebtStatement(ctx.supabase, ctx.companyId, settings.accounts, from, through)
  if (!statement.ok) return NextResponse.json({ error: { code: 'OWNER_DEBT_STATEMENT_MISMATCH', message: statement.reason } }, { status: 409 })
  const pdf = await renderOwnerDebtStatementPdf({
    company: { name: company.data?.company_name ?? '', orgNumber: company.data?.org_number ?? null },
    from,
    through,
    accounts: statement.accounts,
    computedAt: today,
  })
  return new NextResponse(Buffer.from(pdf), {
    headers: {
      'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="skuldspecifikation-${through}.pdf"`,
      'Cache-Control': 'private, no-store',
    },
  })
})
