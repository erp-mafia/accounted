import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import {
  dateColumn,
  decimalColumn,
  integerColumn,
  parseCellDate,
  reportToWorkbook,
  textColumn,
  type SheetSpec,
} from '@/lib/reports/xlsx-export'
import { euSalesListOf } from '@/lib/vat/vat-registration-rules'
import type { BuiltReport } from './report'
import type { RegistrationFigureLine, RegistrationPurchaseKind, RegistrationSaleKind, RegistrationTieOutRow, RegistrationVoucher, UnplacedReason } from './types'

/**
 * The report as a workbook: the figures, the EU sales list, the return's lines,
 * the verifikat behind every figure, and what the ledger says. Headers are
 * Swedish, as in the other report files.
 */

const SALES: Record<RegistrationSaleKind, string> = {
  local: 'Försäljning i landet',
  reverse_charge: 'Försäljning där köparen redovisar momsen',
  eu: 'Varor till andra EU-länder',
  export: 'Export',
}
const PURCHASES: Record<RegistrationPurchaseKind, string> = {
  local_vat: 'Inköp med landets moms',
  local_reverse_charge: 'Inköp i landet med omvänd betalningsskyldighet',
  eu_acquisition: 'Varor från andra EU-länder',
  import: 'Import, moms i deklarationen',
  unknown: 'Inköp utan leverantörsfaktura',
}
const UNPLACED: Record<UnplacedReason, string> = {
  vat_without_sale: 'Moms utan försäljning i verifikatet',
  vat_without_purchase: 'Moms utan inköp i verifikatet',
  opening_balance: 'Ingående balans',
}
const PURPOSES: Record<RegistrationTieOutRow['purpose'], string> = {
  sales_local: SALES.local,
  sales_reverse_charge: SALES.reverse_charge,
  sales_eu: SALES.eu,
  sales_export: SALES.export,
  output_vat: 'Utgående moms',
  output_vat_self: 'Moms företaget självt redovisar',
  input_vat: 'Ingående moms',
  input_vat_self: 'Ingående moms',
  settlement: 'Momsavräkning',
}
const kindText = ({ section, kind }: Pick<RegistrationFigureLine, 'section' | 'kind'>) =>
  section === 'sales' ? SALES[kind as RegistrationSaleKind] : PURCHASES[kind as RegistrationPurchaseKind]

const voucherCells = (voucher: RegistrationVoucher) => [formatVoucher(voucher), parseCellDate(voucher.entry_date), voucher.description]
const VOUCHER_COLUMNS = [textColumn('Verifikat'), dateColumn('Datum'), textColumn('Beskrivning')]

/** Ties a sheet's rows to its mapRow, which the workbook's list of sheets does not. */
const sheet = <Row>(spec: SheetSpec<Row>) => spec

export function vatRegistrationWorkbook({ report, lines }: BuiltReport): Promise<Buffer> {
  const { currency } = report.registration
  const { totals } = report
  const figures = [
    ...report.sales.map((row) => ({
      text: SALES[row.kind], rate: row.rate, base: row.base, vat: row.vat, deductible: null,
      base_sek: row.base_sek, vat_sek: row.vat_sek, deductible_sek: null, accounts: row.accounts, vouchers: row.voucher_count,
    })),
    ...report.purchases.map((row) => ({
      text: PURCHASES[row.kind], rate: row.rate, base: row.base, vat: row.vat_owed, deductible: row.vat_deductible,
      base_sek: row.base_sek, vat_sek: row.vat_owed_sek, deductible_sek: row.vat_deductible_sek, accounts: row.accounts, vouchers: row.voucher_count,
    })),
    {
      text: 'Summa moms', rate: null, base: null, vat: totals.output_vat, deductible: totals.input_vat,
      base_sek: null, vat_sek: totals.output_vat_sek, deductible_sek: totals.input_vat_sek, accounts: [], vouchers: null,
    },
    {
      text: 'Att betala (minus: att få tillbaka)', rate: null, base: null, vat: totals.vat_to_pay, deductible: null,
      base_sek: null, vat_sek: totals.vat_to_pay_sek, deductible_sek: null, accounts: [], vouchers: null,
    },
  ]
  const apart = [
    ...report.settlements.map((voucher) => ({ ...voucher, why: voucher.known_by_amount ? 'Momsavräkning, känd på beloppet' : 'Momsavräkning' })),
    ...report.unplaced.map((voucher) => ({ ...voucher, why: UNPLACED[voucher.reason] })),
  ]

  const form = report.return_form
  const list = euSalesListOf(report.registration)
  const listed = [
    ...(list === 'one_amount' ? [{ title: 'Hela euro till listan', amount: 'return_amount' as const }] : []),
    ...(list === 'credited_apart'
      ? [{ title: 'Hela euro till listan, kod 21', amount: 'return_amount' as const }, { title: 'Hela euro till listan, kod 25', amount: 'return_credited' as const }]
      : []),
  ]
  const formRows = form && [
    ...form.lines,
    // The French form has a line for it (TD or 25), the Dutch one shows it without a number.
    ...(form.form === 'NL'
      ? [{ line: null, code: null, label_sv: form.vat_to_pay < 0 ? 'Att få tillbaka' : 'Att betala', base: null, vat: Math.abs(form.vat_to_pay) }]
      : []),
    ...form.notes.map((note) => ({ line: 'Obs', code: null, label_sv: note.message_sv, base: null, vat: null })),
  ]
  return reportToWorkbook([
    sheet({
      name: 'Moms',
      columns: [
        textColumn('Slag'),
        decimalColumn('Momssats (%)'),
        decimalColumn(`Belopp utan moms (${currency})`),
        decimalColumn(`Moms att redovisa (${currency})`),
        decimalColumn(`Moms att dra av (${currency})`),
        decimalColumn('Belopp utan moms (SEK)'),
        decimalColumn('Moms att redovisa (SEK)'),
        decimalColumn('Moms att dra av (SEK)'),
        textColumn('Konton'),
        integerColumn('Verifikat'),
      ],
      rows: figures,
      mapRow: (row) => [
        row.text, row.rate, row.base, row.vat, row.deductible, row.base_sek, row.vat_sek, row.deductible_sek, row.accounts.join(', '), row.vouchers,
      ],
    }),
    sheet({
      name: 'EU-försäljning',
      columns: [
        textColumn('Köparens momsnummer'),
        textColumn('Köpare'),
        decimalColumn(`Belopp (${currency})`),
        ...listed.map(({ title }) => integerColumn(title)),
        decimalColumn('Belopp (SEK)'),
        integerColumn('Verifikat'),
      ],
      rows: report.eu_sales,
      mapRow: (row) => [
        row.buyer_vat_number ?? 'Saknas',
        row.buyer_name,
        row.amount,
        ...listed.map(({ amount }) => row[amount]),
        row.amount_sek,
        row.voucher_count,
      ],
    }),
    ...(formRows
      ? [sheet({
          name: 'Blankettens rader',
          columns: [textColumn('Rad'), textColumn('Kod'), textColumn('Vad'), integerColumn('Belopp utan moms (EUR)'), integerColumn('Moms (EUR)')],
          rows: formRows,
          mapRow: (line) => [line.line, line.code, line.label_sv, line.base, line.vat],
        })]
      : []),
    sheet({
      name: 'Verifikat',
      columns: [
        ...VOUCHER_COLUMNS,
        textColumn('Slag'),
        decimalColumn('Momssats (%)'),
        decimalColumn(`Belopp utan moms (${currency})`),
        decimalColumn(`Moms att redovisa (${currency})`),
        decimalColumn(`Moms att dra av (${currency})`),
        decimalColumn('Belopp utan moms (SEK)'),
        decimalColumn('Moms att redovisa (SEK)'),
        decimalColumn('Moms att dra av (SEK)'),
        // As text: a rate has more decimals than an amount column shows.
        textColumn('Kurs'),
        textColumn('Köparens momsnummer'),
      ],
      rows: lines,
      mapRow: (line) => [
        ...voucherCells(line),
        kindText(line),
        line.rate,
        line.base,
        line.vat,
        line.vat_deductible,
        line.base_sek,
        line.vat_sek,
        line.vat_deductible_sek,
        line.exchange_rate === null ? null : String(line.exchange_rate),
        line.buyer_vat_number,
      ],
    }),
    sheet({
      name: 'Utanför siffrorna',
      columns: [...VOUCHER_COLUMNS, textColumn('Varför'), decimalColumn('Utgående moms (SEK)'), decimalColumn('Ingående moms (SEK)')],
      rows: apart,
      mapRow: (row) => [...voucherCells(row), row.why, row.output_vat_sek, row.input_vat_sek],
    }),
    sheet({
      name: 'Avstämning',
      columns: [
        textColumn('Vad'),
        textColumn('Konton'),
        decimalColumn('Bokfört (SEK)'),
        decimalColumn('I siffrorna (SEK)'),
        decimalColumn('Momsavräkning (SEK)'),
        decimalColumn('Ej placerat (SEK)'),
        decimalColumn('Övrigt (SEK)'),
        decimalColumn('Skillnad (SEK)'),
      ],
      rows: report.tie_out.rows,
      mapRow: (row) => [
        row.rate === null ? PURPOSES[row.purpose] : `${PURPOSES[row.purpose]}, ${String(row.rate).replace('.', ',')} %`,
        row.accounts.join(', '),
        row.ledger_sek,
        row.figures_sek,
        row.settled_sek,
        row.unplaced_sek,
        row.other_sek,
        row.difference_sek,
      ],
    }),
    sheet({
      name: 'Kontrollera',
      columns: [textColumn('Vad'), textColumn('Verifikat'), textColumn('Fakturor')],
      rows: report.warnings,
      mapRow: (warning) => [
        warning.message_sv,
        warning.vouchers.map((voucher) => formatVoucher(voucher)).join(', '),
        warning.documents.map((document) => document.number ?? document.date).join(', '),
      ],
    }),
  ])
}
