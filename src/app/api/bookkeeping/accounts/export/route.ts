import { withRouteContext } from '@/lib/api/with-route-context'
import { fileResponse } from '@/lib/api/file-response'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { exportFilename } from '@/lib/reports/xlsx-export'
import { fetchKontoplanExportAccounts, kontoplanCsv } from '@/lib/reports/kontoplan-export'

/**
 * GET /api/bookkeeping/accounts/export
 *
 * The company's kontoplan as CSV, every account active or not, with its
 * momskod, standard moms, the momsdeklaration ruta it reports to and its SRU
 * code (lib/reports/kontoplan-export.ts). Read-only: viewers may export.
 */
export const GET = withRouteContext('bookkeeping.accounts.export', async (_request, { supabase, companyId }) => {
  // read-error-ignored: the company name only names the downloaded file; an unread one names it without it
  const [accounts, { data: company }] = await Promise.all([
    fetchKontoplanExportAccounts(supabase, companyId),
    supabase.from('company_settings').select('company_name').eq('company_id', companyId).maybeSingle(),
  ])

  return fileResponse(await kontoplanCsv(accounts), {
    filename: exportFilename('kontoplan', company?.company_name ?? '', todayIsoStockholm(), 'csv'),
    contentType: 'text/csv; charset=utf-8',
  })
})
