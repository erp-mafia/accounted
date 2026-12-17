import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import { NextResponse } from 'next/server'
import { generateJournalRegister } from '@/lib/reports/journal-register'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { withRouteContext } from '@/lib/api/with-route-context'
import {
  reportToWorkbook,
  textColumn,
  currencyColumn,
  dateColumn,
  parseCellDate,
  xlsxFilename,
} from '@/lib/reports/xlsx-export'

import { getErrorMessage as getUserErrorMessage } from '@/lib/errors/get-error-message'
import { fileResponse } from '@/lib/api/file-response'

interface FlatRow {
  voucher: string
  date: Date | null
  description: string
  source_type: string
  status: string
  account_number: string
  account_name: string
  debit: number
  credit: number
}


export const GET = withRouteContext('report.journal_register.xlsx', async (request, { supabase, companyId, log, requestId }) => {
  const { searchParams } = new URL(request.url)
  const periodId = searchParams.get('period_id')

  if (!periodId) {
    return NextResponse.json({ error: 'period_id is required' }, { status: 400 })
  }

  const { data: companyRow } = await supabase
    .from('company_settings')
    .select('company_name')
    .eq('company_id', companyId)
    .single()

  try {
    const report = await generateJournalRegister(supabase, companyId, periodId)

    // Flatten: one row per (entry, line). Voucher metadata repeats so the
    // file is filterable in Excel without losing context.
    const rows: FlatRow[] = []
    for (const entry of report.entries) {
      const voucherLabel = formatVoucher(entry)
      for (const line of entry.lines) {
        rows.push({
          voucher: voucherLabel,
          date: parseCellDate(entry.date),

          description: entry.description,
          source_type: entry.source_type,
          status: entry.status,
          account_number: line.account_number,
          account_name: line.account_name,
          debit: line.debit,
          credit: line.credit,
        })
      }
    }

    const buffer = await reportToWorkbook<FlatRow>([
      {
        name: 'Grundbok',
        columns: [
          textColumn('Verifikat'),
          dateColumn('Datum'),
          textColumn('Beskrivning'),
          textColumn('Källa'),
          textColumn('Status'),
          textColumn('Konto'),
          textColumn('Kontonamn'),
          currencyColumn('Debet'),
          currencyColumn('Kredit'),
        ],
        rows,
        mapRow: (r) => [
          r.voucher,
          r.date,
          r.description,
          r.source_type,
          r.status,
          r.account_number,
          r.account_name,
          r.debit,
          r.credit,
        ],
      },
    ])

    const filename = xlsxFilename('grundbok', companyRow?.company_name ?? '', report.period.end)
    return fileResponse(new Uint8Array(buffer), { filename: filename, contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' })
  } catch (err) {
    // The period is not the active company's (a page still holding the
    // previous company's year after a company switch): a stale request.
    if ((err as { code?: unknown } | null)?.code === 'PERIOD_NOT_FOUND') {
      return errorResponseFromCode('PERIOD_NOT_FOUND', log.child({ periodId }), { requestId })
    }
    return NextResponse.json(
      { error: err instanceof Error ? getUserErrorMessage(err) : 'Kunde inte generera grundbok' },
      { status: 500 }
    )
  }
}, { requireCompleteLedger: true })
