import { Document, Page, Text, View, Image, StyleSheet } from '@react-pdf/renderer'
import { swedishMonthName } from '@/lib/dates/swedish-months'
import { pdfText, pdfAmount } from '@/lib/pdf/number-text'
import { roundOre } from '@/lib/money'
import { getBranding } from '@/lib/branding/service'
import {
  payslipVacationBalanceLines,
  type PayslipVacationBalance,
} from '@/lib/salary/payslips/vacation-balance-lines'

/**
 * Pay slip PDF template (Lönespecifikation).
 *
 * Legally required per BFL as räkenskapsinformation/underlag.
 * Subject to 7-year retention per BFL 7 kap.
 *
 * Contents:
 * - Company + employee identification
 * - Line items (salary, absence, benefits, deductions)
 * - Gross → Tax → Net summary with tax table reference
 * - Employer cost breakdown (avgifter, vacation accrual), when employerCost is set
 * - YTD totals (cumulative year-to-date)
 * - Vacation balance (semestersaldo) frozen with the run, when it has one
 * - Calculation breakdown (every formula step), when breakdownSteps is set
 *
 * Which of the two optional sections a copy carries is decided upstream by
 * its audience (build-payslip-data), never here: the template prints what
 * the data holds.
 */

const styles = StyleSheet.create({
  page: {
    fontFamily: 'Helvetica',
    fontSize: 9,
    padding: 40,
    color: '#1a1a1a',
  },
  header: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    marginBottom: 20,
  },
  title: {
    fontSize: 16,
    fontFamily: 'Helvetica-Bold',
    marginBottom: 4,
  },
  subtitle: {
    fontSize: 10,
    color: '#666',
  },
  companyName: {
    fontSize: 12,
    fontFamily: 'Helvetica-Bold',
  },
  companyInfo: {
    fontSize: 8,
    color: '#666',
    marginTop: 2,
  },
  // The company's logo above its name, contained like on its own invoices.
  logo: {
    maxWidth: 180,
    maxHeight: 48,
    objectFit: 'contain',
    alignSelf: 'flex-end',
    marginBottom: 6,
  },
  section: {
    marginBottom: 14,
  },
  sectionTitle: {
    fontSize: 10,
    fontFamily: 'Helvetica-Bold',
    marginBottom: 6,
    paddingBottom: 3,
    borderBottomWidth: 1,
    borderBottomColor: '#e0e0e0',
  },
  row: {
    flexDirection: 'row',
    paddingVertical: 3,
  },
  rowAlt: {
    flexDirection: 'row',
    paddingVertical: 3,
    backgroundColor: '#f8f8f8',
  },
  headerRow: {
    flexDirection: 'row',
    paddingVertical: 4,
    borderBottomWidth: 1,
    borderBottomColor: '#ccc',
    marginBottom: 2,
  },
  colDesc: { flex: 3.5 },
  colQty: { flex: 1, textAlign: 'right' as const },
  colRate: { flex: 1.5, textAlign: 'right' as const },
  colAmount: { flex: 1.5, textAlign: 'right' as const },
  // A text row's words run across Beskrivning, Antal and á-pris.
  colText: { flex: 6 },
  headerText: {
    fontSize: 8,
    fontFamily: 'Helvetica-Bold',
    color: '#666',
    textTransform: 'uppercase' as const,
  },
  summaryRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    paddingVertical: 3,
  },
  summaryLabel: {
    fontSize: 9,
    color: '#444',
  },
  summaryValue: {
    fontSize: 9,
    fontFamily: 'Helvetica-Bold',
    textAlign: 'right' as const,
  },
  totalRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    paddingVertical: 6,
    borderTopWidth: 2,
    borderTopColor: '#1a1a1a',
    marginTop: 4,
  },
  totalLabel: {
    fontSize: 11,
    fontFamily: 'Helvetica-Bold',
  },
  totalValue: {
    fontSize: 11,
    fontFamily: 'Helvetica-Bold',
    textAlign: 'right' as const,
  },
  infoGrid: {
    flexDirection: 'row',
    gap: 20,
    marginBottom: 14,
  },
  infoColumn: {
    flex: 1,
  },
  infoLabel: {
    fontSize: 7,
    color: '#999',
    textTransform: 'uppercase' as const,
    marginBottom: 1,
  },
  infoValue: {
    fontSize: 9,
    marginBottom: 6,
  },
  breakdownSection: {
    marginTop: 10,
    padding: 10,
    backgroundColor: '#f5f5f5',
    borderRadius: 3,
  },
  breakdownTitle: {
    fontSize: 9,
    fontFamily: 'Helvetica-Bold',
    marginBottom: 6,
  },
  breakdownRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    paddingVertical: 1.5,
  },
  breakdownLabel: {
    fontSize: 7.5,
    color: '#555',
    flex: 3,
  },
  breakdownFormula: {
    fontSize: 7,
    color: '#888',
    flex: 3,
    fontFamily: 'Courier',
  },
  breakdownValue: {
    fontSize: 7.5,
    textAlign: 'right' as const,
    flex: 1.5,
  },
  footer: {
    position: 'absolute' as const,
    bottom: 30,
    left: 40,
    right: 40,
    borderTopWidth: 1,
    borderTopColor: '#e0e0e0',
    paddingTop: 6,
    fontSize: 7,
    color: '#999',
    textAlign: 'center' as const,
  },
  ytdSection: {
    marginTop: 10,
  },
  ytdRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    paddingVertical: 2,
  },
  ytdLabel: {
    fontSize: 8,
    color: '#666',
  },
  ytdValue: {
    fontSize: 8,
    color: '#666',
    textAlign: 'right' as const,
  },
})

export interface PayslipData {
  // Company
  companyName: string
  companyOrgNumber: string
  companyAddress?: string
  /** The company logo as an embedded PNG data URL (lib/pdf/logo.ts); null or absent prints none. */
  companyLogoUrl?: string | null

  // Employee
  employeeName: string
  personnummerMasked: string // YYYYMMDD-XXXX
  employmentType: string

  // Period
  periodYear: number
  periodMonth: number
  paymentDate: string
  /** Avvikelseperiod "YYYY-MM-DD - YYYY-MM-DD" when it is not the pay month itself. */
  deviationPeriodLabel?: string | null

  // Line items
  lineItems: PayslipLineItem[]

  // Summary
  grossSalary: number
  /** Total preliminary tax, the extra included. */
  taxWithheld: number
  /** The requested förhöjt skatteavdrag inside taxWithheld (SFL 11 kap. 22 §), printed on its own row. */
  extraTaxWithheld?: number
  netSalary: number
  taxReference: string // e.g. "Tabell 33, kolumn 1"

  // Employer cost. null when the section is not printed: the employee copy
  // of a company that turned it off (lib/salary/payslips/build-payslip-data).
  employerCost: PayslipEmployerCost | null

  // YTD. ytdNet is null when the cutover opening balance had no historical
  // net: the accumulator then prints "Underlag saknas" instead of a false 0.
  ytdGross: number
  ytdTax: number
  ytdNet: number | null

  // Bank
  bankAccount?: string // masked

  // Calculation breakdown. Absent when there are no steps, or on the employee
  // copy of a company that turned the section off.
  breakdownSteps?: { label: string; formula: string; output: number }[]

  // Semestersaldo frozen on the run row; null (or absent) prints no block:
  // a run not approved yet, approved before the balance was recorded, or an
  // employee without paid semesterdagar.
  vacationBalance?: PayslipVacationBalance | null
}

export interface PayslipEmployerCost {
  avgifterRate: number
  avgifterAmount: number
  vacationAccrual: number
  vacationAccrualAvgifter: number
  totalEmployerCost: number
}

export interface PayslipLineItem {
  description: string
  quantity?: number
  unitPrice?: number
  amount: number
  /** A text row (lib/salary/text-rows.ts): words across the row, no amount printed. */
  text?: boolean
}

// Amounts print through pdfAmount, whose sign guard keeps a negative line
// (deduction, absence) from printing as an addition (issue #1982). The two
// other U+2212 sources on this page are handled at their render sites: the
// Preliminär skatt prefix (an ASCII hyphen) and the breakdown formula strings
// from the calculation engine (pdfText).

export function PayslipPDF({ data }: { data: PayslipData }) {
  const periodLabel = `${swedishMonthName(data.periodMonth)} ${data.periodYear}`
  const extraTax = data.extraTaxWithheld ?? 0

  return (
    <Document>
      <Page size="A4" style={styles.page}>
        {/* Header */}
        <View style={styles.header}>
          <View>
            <Text style={styles.title}>Lönespecifikation</Text>
            <Text style={styles.subtitle}>{periodLabel}</Text>
          </View>
          <View style={{ alignItems: 'flex-end' as const }}>
            {data.companyLogoUrl ? (
              // A PDF image (@react-pdf), not an HTML <img>: it has no alt.
              // eslint-disable-next-line jsx-a11y/alt-text
              <Image src={data.companyLogoUrl} style={styles.logo} />
            ) : null}
            <Text style={styles.companyName}>{data.companyName}</Text>
            <Text style={styles.companyInfo}>Org.nr {data.companyOrgNumber}</Text>
            {data.companyAddress && <Text style={styles.companyInfo}>{data.companyAddress}</Text>}
          </View>
        </View>

        {/* Employee + Period info */}
        <View style={styles.infoGrid}>
          <View style={styles.infoColumn}>
            <Text style={styles.infoLabel}>Anställd</Text>
            <Text style={styles.infoValue}>{data.employeeName}</Text>
            <Text style={styles.infoLabel}>Personnummer</Text>
            <Text style={styles.infoValue}>{data.personnummerMasked}</Text>
          </View>
          <View style={styles.infoColumn}>
            <Text style={styles.infoLabel}>Period</Text>
            <Text style={styles.infoValue}>{periodLabel}</Text>
            {data.deviationPeriodLabel ? (
              <>
                <Text style={styles.infoLabel}>Avvikelseperiod</Text>
                <Text style={styles.infoValue}>{data.deviationPeriodLabel}</Text>
              </>
            ) : null}
            <Text style={styles.infoLabel}>Utbetalningsdag</Text>
            <Text style={styles.infoValue}>{data.paymentDate}</Text>
          </View>
          <View style={styles.infoColumn}>
            <Text style={styles.infoLabel}>Skattetabell</Text>
            <Text style={styles.infoValue}>{data.taxReference}</Text>
            {data.bankAccount && (
              <>
                <Text style={styles.infoLabel}>Bankkonto</Text>
                <Text style={styles.infoValue}>{data.bankAccount}</Text>
              </>
            )}
          </View>
        </View>

        {/* Line items table */}
        <View style={styles.section}>
          <Text style={styles.sectionTitle}>Lönespecifikation</Text>
          <View style={styles.headerRow}>
            <Text style={[styles.headerText, styles.colDesc]}>Beskrivning</Text>
            <Text style={[styles.headerText, styles.colQty]}>Antal</Text>
            <Text style={[styles.headerText, styles.colRate]}>á-pris</Text>
            <Text style={[styles.headerText, styles.colAmount]}>Belopp</Text>
          </View>
          {data.lineItems.map((item, i) =>
            item.text ? (
              <View key={i} style={i % 2 === 1 ? styles.rowAlt : styles.row}>
                <Text style={styles.colText}>{pdfText(item.description)}</Text>
                <View style={styles.colAmount} />
              </View>
            ) : (
              <View key={i} style={i % 2 === 1 ? styles.rowAlt : styles.row}>
                <Text style={styles.colDesc}>{item.description}</Text>
                <Text style={styles.colQty}>{item.quantity != null ? item.quantity : ''}</Text>
                <Text style={styles.colRate}>{item.unitPrice != null ? pdfAmount(item.unitPrice) : ''}</Text>
                <Text style={styles.colAmount}>{pdfAmount(item.amount)}</Text>
              </View>
            ),
          )}
        </View>

        {/* Summary: Gross → Tax → Net */}
        <View style={styles.section}>
          <View style={styles.summaryRow}>
            <Text style={styles.summaryLabel}>Bruttolön</Text>
            <Text style={styles.summaryValue}>{pdfAmount(data.grossSalary)}</Text>
          </View>
          <View style={styles.summaryRow}>
            <Text style={styles.summaryLabel}>Preliminär skatt ({data.taxReference})</Text>
            <Text style={styles.summaryValue}>-{pdfAmount(roundOre(data.taxWithheld - extraTax))}</Text>
          </View>
          {extraTax > 0 && (
            <View style={styles.summaryRow}>
              <Text style={styles.summaryLabel}>Extra skatteavdrag (begärt)</Text>
              <Text style={styles.summaryValue}>-{pdfAmount(extraTax)}</Text>
            </View>
          )}
          <View style={styles.totalRow}>
            <Text style={styles.totalLabel}>Nettolön (utbetalas)</Text>
            <Text style={styles.totalValue}>{pdfAmount(data.netSalary)}</Text>
          </View>
        </View>

        {/* Employer cost: printed unless this copy's audience left it out */}
        {data.employerCost && (
          <View style={styles.section}>
            <Text style={styles.sectionTitle}>Arbetsgivarkostnad</Text>
            <View style={styles.summaryRow}>
              <Text style={styles.summaryLabel}>Arbetsgivaravgifter ({(data.employerCost.avgifterRate * 100).toFixed(2)}%)</Text>
              <Text style={styles.summaryValue}>{pdfAmount(data.employerCost.avgifterAmount)}</Text>
            </View>
            <View style={styles.summaryRow}>
              <Text style={styles.summaryLabel}>Semesteravsättning</Text>
              <Text style={styles.summaryValue}>{pdfAmount(data.employerCost.vacationAccrual)}</Text>
            </View>
            <View style={styles.summaryRow}>
              <Text style={styles.summaryLabel}>Sociala avgifter på semester</Text>
              <Text style={styles.summaryValue}>{pdfAmount(data.employerCost.vacationAccrualAvgifter)}</Text>
            </View>
            <View style={styles.totalRow}>
              <Text style={styles.totalLabel}>Total arbetsgivarkostnad</Text>
              <Text style={styles.totalValue}>{pdfAmount(data.employerCost.totalEmployerCost)}</Text>
            </View>
          </View>
        )}

        {/* YTD */}
        <View style={styles.ytdSection}>
          <Text style={[styles.sectionTitle, { fontSize: 9 }]}>Ackumulerat {data.periodYear}</Text>
          <View style={styles.ytdRow}>
            <Text style={styles.ytdLabel}>Brutto</Text>
            <Text style={styles.ytdValue}>{pdfAmount(data.ytdGross)}</Text>
          </View>
          <View style={styles.ytdRow}>
            <Text style={styles.ytdLabel}>Skatt</Text>
            <Text style={styles.ytdValue}>{pdfAmount(data.ytdTax)}</Text>
          </View>
          <View style={styles.ytdRow}>
            <Text style={styles.ytdLabel}>Netto</Text>
            <Text style={styles.ytdValue}>{data.ytdNet === null ? 'Underlag saknas' : pdfAmount(data.ytdNet)}</Text>
          </View>
        </View>

        {/* Vacation balance: only the kinds that apply */}
        {data.vacationBalance && (
          <View style={styles.ytdSection}>
            <Text style={[styles.sectionTitle, { fontSize: 9 }]}>Semester</Text>
            {payslipVacationBalanceLines(data.vacationBalance).map((line) => (
              <View key={line.label} style={styles.ytdRow}>
                <Text style={styles.ytdLabel}>{line.label}</Text>
                <Text style={styles.ytdValue}>{pdfText(line.value)}</Text>
              </View>
            ))}
          </View>
        )}

        {/* Calculation breakdown: printed when this copy carries steps */}
        {data.breakdownSteps && data.breakdownSteps.length > 0 && (
          <View style={styles.breakdownSection}>
            <Text style={styles.breakdownTitle}>Beräkningsunderlag</Text>
            {data.breakdownSteps.map((step, i) => (
              <View key={i} style={styles.breakdownRow}>
                <Text style={styles.breakdownLabel}>{step.label}</Text>
                <Text style={styles.breakdownFormula}>{pdfText(step.formula)}</Text>
                <Text style={styles.breakdownValue}>{pdfAmount(step.output)}</Text>
              </View>
            ))}
          </View>
        )}

        {/* Footer */}
        <Text style={styles.footer}>
          {data.companyName} · Org.nr {data.companyOrgNumber} · Lönespecifikation {periodLabel} · Genererad av {getBranding().appName.toLowerCase()}
        </Text>
      </Page>
    </Document>
  )
}
