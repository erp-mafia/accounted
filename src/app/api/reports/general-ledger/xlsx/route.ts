import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import { NextResponse } from 'next/server'
import { generateGeneralLedger } from '@/lib/reports/general-ledger'
import { withRouteContext } from '@/lib/api/with-route-context'
import {
  parseDimensionSelectionParams,
  dimensionFilterBags,
  dimensionFilterDisclosure,
  dimensionFilterFileSuffix,
} from '@/lib/reports/dimension-filter'
import { parseReportDateRange } from '@/lib/reports/date-range'
import { formatLineDimensions, loadDimensionNames } from '@/lib/reports/dimension-labels'
import {
  reportToWorkbook,
  textColumn,
  currencyColumn,
  dateColumn,
  xlsxFilename,
  parseCellDate,
} from '@/lib/reports/xlsx-export'
import { getErrorMessage as getUserErrorMessage } from '@/lib/errors/get-error-message'
import { fileResponse } from '@/lib/api/file-response'
import { readReportPeriod } from '@/lib/reports/report-period'

interface FlatRow {
  account_number: string
  account_name: string
  date: Date | string
  voucher: string
  description: string
  source_type: string
  debit: number
  credit: number
  balance: number
  /** The line's tags, "Kostnadsställe KS01, Projekt P100"; '' on IB/UB rows. */
  dimensions: string
}

export const GET = withRouteContext('report.general_ledger.xlsx', async (request, { supabase, companyId }) => {
  const { searchParams } = new URL(request.url)
  const periodId = searchParams.get('period_id')
  const accountFrom = searchParams.get('account_from') || undefined
  const accountTo = searchParams.get('account_to') || undefined

  if (!periodId) {
    return NextResponse.json({ error: 'period_id is required' }, { status: 400 })
  }

  const { data: companyRow } = await supabase
    .from('company_settings')
    .select('company_name')
    .eq('company_id', companyId)
    .single()

  const dimFilter = parseDimensionSelectionParams(searchParams)
  if (!dimFilter.ok) {
    return NextResponse.json({ error: dimFilter.error }, { status: 400 })
  }

  // Validate the optional date sub-range against the fiscal period bounds.
  const period = await readReportPeriod(supabase, companyId, periodId)

  const parsed = parseReportDateRange(searchParams, period)
  if (!parsed.ok) {
    return NextResponse.json({ error: parsed.error }, { status: 400 })
  }
  const range = parsed.range

  try {
    const report = await generateGeneralLedger(supabase, companyId, periodId, accountFrom, accountTo, {
      dimensions: dimFilter.dimensions,
      fromDate: range.fromDate,
      toDate: range.toDate,
      // The screen's "Visa inaktiva konton": the file lists the same accounts.
      ...(searchParams.get('include_inactive') === 'true' ? { includeInactive: true } : {}),
    })

    // The web huvudbok shows each line's tags; the file carries them too, in
    // a last column so the existing columns keep their positions. Only when
    // some exported line is tagged: a company without dimensions gets the
    // same file as before, and no registry read.
    const tagged = report.accounts.some((acc) =>
      acc.lines.some((line) => line.dimensions && Object.keys(line.dimensions).length > 0),
    )
    const dimensionNames = tagged
      ? await loadDimensionNames(supabase, companyId)
      : new Map<string, string>()

    // Flatten accounts + their lines into a single sheet. Each account contributes
    // an opening-balance row, its lines (with running balance), and a closing
    // row: matching how huvudbok is read in Fortnox/Visma.
    const rows: FlatRow[] = []
    for (const acc of report.accounts) {
      rows.push({
        account_number: acc.account_number,
        account_name: acc.account_name,
        date: '',
        voucher: '',
        description: 'Ingående balans',
        source_type: '',
        debit: 0,
        credit: 0,
        balance: acc.opening_balance,
        dimensions: '',
      })
      for (const line of acc.lines) {
        rows.push({
          account_number: acc.account_number,
          account_name: acc.account_name,
          // Preserve the original ISO string in the cell if parsing fails (avoids
          // NaN dates polluting the workbook).
          date: parseCellDate(line.date) ?? line.date,
          voucher: formatVoucher(line),
          description: line.description,
          source_type: line.source_type,
          debit: line.debit,
          credit: line.credit,
          balance: line.balance,
          dimensions: formatLineDimensions(line.dimensions, dimensionNames),
        })
      }
      rows.push({
        account_number: acc.account_number,
        account_name: acc.account_name,
        date: '',
        voucher: '',
        description: 'Utgående balans',
        source_type: '',
        debit: acc.total_debit,
        credit: acc.total_credit,
        balance: acc.closing_balance,
        dimensions: '',
      })
    }

    // Partial-view disclosure: a filtered huvudbok opens each account at the
    // object's own IB (its tagged IB lines, issue #3313), not the account's
    // full IB: the export must say so or a project-filtered ledger reads as a
    // full one.
    const disclosure = dimensionFilterDisclosure(dimFilter.dimensions)
    if (disclosure) {
      rows.unshift({
        account_number: disclosure,
        account_name: '',
        date: null as unknown as Date,
        voucher: '',
        description: dimensionFilterBags(dimFilter.dimensions).length > 1
          ? 'Ingående balans avser endast objektens egna IB-rader'
          : 'Ingående balans avser endast objektets egna IB-rader',
        source_type: '',
        debit: null as unknown as number,
        credit: null as unknown as number,
        balance: null as unknown as number,
        dimensions: '',
      })
    }

    const buffer = await reportToWorkbook<FlatRow>([
      {
        name: 'Huvudbok',
        columns: [
          textColumn('Konto'),
          textColumn('Kontonamn'),
          dateColumn('Datum'),
          textColumn('Verifikat'),
          textColumn('Beskrivning'),
          textColumn('Källa'),
          currencyColumn('Debet'),
          currencyColumn('Kredit'),
          currencyColumn('Saldo'),
          ...(tagged ? [textColumn('Dimensioner')] : []),
        ],
        rows,
        mapRow: (r) => [
          r.account_number,
          r.account_name,
          r.date instanceof Date ? r.date : null,
          r.voucher,
          r.description,
          r.source_type,
          r.debit,
          r.credit,
          r.balance,
          ...(tagged ? [r.dimensions] : []),
        ],
      },
    ])

    const filename = xlsxFilename(`huvudbok${dimensionFilterFileSuffix(dimFilter.dimensions)}`, companyRow?.company_name ?? '', report.period.end)
    return fileResponse(new Uint8Array(buffer), { filename: filename, contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' })
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? getUserErrorMessage(err) : 'Kunde inte skapa huvudboken' },
      { status: 500 }
    )
  }
}, { requireCompleteLedger: true })
