import { Document, Page, StyleSheet, Text, View, renderToBuffer } from '@react-pdf/renderer'
import { formatAmount, styles, type OrderUnderlagCompany } from './order-underlag'
import { UnderlagFooter } from './underlag-kontering'

/**
 * Utbetalningsrapport: what a payout from Stripe is made of, as the underlag
 * of the verifikat that books it. The Stripe extension builds the model from
 * Stripe's balance transactions and archives the PDF
 * (extensions/general/stripe/lib/payout-report.ts and payout-reports.ts).
 *
 * Swedish-only on purpose: underlag is räkenskapsinformation, like the
 * webshop payouts' specification (payout-underlag.tsx).
 */

export interface PayoutReportModel {
  payoutId: string
  accountLabel: string
  currency: string
  /** The Swedish day the payout left the Stripe balance. */
  date: string
  /** The day Stripe expects the money in the bank. */
  arrivalDate: string
  kinds: Array<{ label: string; count: number; gross: number; fee: number; net: number }>
  rows: Array<{ date: string; text: string; gross: number; fee: number; net: number }>
  /** The rows are sums per day and kind: the payout is too large to list line by line. */
  perDay: boolean
  count: number
  gross: number
  fee: number
  /** What Stripe paid out: the sum of the rows, and the payout's own amount. */
  net: number
}

const local = StyleSheet.create({
  colDate: { width: 62, color: '#1a1a1a' },
})

function PayoutReportPDF({
  model,
  company,
  generatedAt,
}: {
  model: PayoutReportModel
  company: OrderUnderlagCompany
  generatedAt: string
}) {
  const amountHeaders = (
    <>
      <Text style={[styles.colAmount, styles.headerCell]}>Brutto</Text>
      <Text style={[styles.colAmount, styles.headerCell]}>Avgift</Text>
      <Text style={[styles.colAmount, styles.headerCell]}>Netto</Text>
    </>
  )
  const amountCells = (row: { gross: number; fee: number; net: number }) => (
    <>
      <Text style={styles.colAmount}>{formatAmount(row.gross)}</Text>
      <Text style={styles.colAmount}>{row.fee ? formatAmount(row.fee) : ''}</Text>
      <Text style={styles.colAmount}>{formatAmount(row.net)}</Text>
    </>
  )
  return (
    <Document>
      <Page size="A4" style={styles.page}>
        <View style={styles.header} fixed>
          <View>
            <Text style={styles.title}>Utbetalningsrapport</Text>
            <Text style={styles.subtitle}>Stripe · {model.date}</Text>
            <Text style={styles.meta}>Utbetalning {model.payoutId}</Text>
            <Text style={styles.meta}>Stripe-konto {model.accountLabel}</Text>
            <Text style={styles.meta}>Beräknas vara på bankkontot {model.arrivalDate}</Text>
          </View>
          <View style={styles.companyInfo}>
            {company.company_name ? <Text style={styles.companyName}>{company.company_name}</Text> : null}
            {company.org_number ? <Text style={styles.meta}>Org.nr: {company.org_number}</Text> : null}
          </View>
        </View>

        <Text style={styles.sectionHeading}>Sammanställning ({model.currency})</Text>
        <View>
          <View style={styles.tableHeader}>
            <Text style={[styles.colName, styles.headerCell]}>Typ</Text>
            <Text style={[styles.colQty, styles.headerCell]}>Antal</Text>
            {amountHeaders}
          </View>
          {model.kinds.map((kind) => (
            <View key={kind.label} style={styles.row} wrap={false}>
              <Text style={styles.colName}>{kind.label}</Text>
              <Text style={styles.colQty}>{kind.count}</Text>
              {amountCells(kind)}
            </View>
          ))}
          <View style={styles.totalRow} wrap={false}>
            <Text style={[styles.colName, styles.bold]}>Utbetalt från Stripe</Text>
            <Text style={[styles.colQty, styles.bold]}>{model.count}</Text>
            <Text style={[styles.colAmount, styles.bold]}>{formatAmount(model.gross)}</Text>
            <Text style={[styles.colAmount, styles.bold]}>{model.fee ? formatAmount(model.fee) : ''}</Text>
            <Text style={[styles.colAmount, styles.bold]}>{formatAmount(model.net)}</Text>
          </View>
        </View>

        <Text style={styles.sectionHeading}>
          {model.perDay ? `Transaktioner per dag (${model.currency})` : `Transaktioner (${model.currency})`}
        </Text>
        <View>
          <View style={styles.tableHeader}>
            <Text style={[local.colDate, styles.headerCell]}>Datum</Text>
            <Text style={[styles.colName, styles.headerCell]}>Beskrivning</Text>
            {amountHeaders}
          </View>
          {model.rows.map((row, i) => (
            <View key={i} style={styles.row} wrap={false}>
              <Text style={local.colDate}>{row.date}</Text>
              <Text style={styles.colName}>{row.text}</Text>
              {amountCells(row)}
            </View>
          ))}
        </View>

        <UnderlagFooter source="Underlag hämtat från Stripe" generatedAt={generatedAt} />
      </Page>
    </Document>
  )
}

export async function renderPayoutReportPdf(args: {
  model: PayoutReportModel
  company: OrderUnderlagCompany
  generatedAt: string
}): Promise<ArrayBuffer> {
  return new Uint8Array(await renderToBuffer(PayoutReportPDF(args))).buffer
}
