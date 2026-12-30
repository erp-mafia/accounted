import { Document, Page, Text, View, StyleSheet } from '@react-pdf/renderer'
import { ledgerTableStyles } from '@/lib/pdf/ledger-table-styles'
import { pdfAmount, pdfTextDeep } from '@/lib/pdf/number-text'
import { formatOrgNumberDisplay } from '@/lib/invariants/org-number'
import { getBranding } from '@/lib/branding/service'
import { todayIsoStockholm } from '@/lib/dates/iso'
import type {
  VerifikatPdfData,
  VerifikatPdfDocumentStrike,
  VerifikatPdfRattelseLine,
  VerifikatPdfStruck,
} from '@/lib/bookkeeping/verifikat-pdf'

/**
 * One verifikation as a PDF, built by buildVerifikatPdf. Swedish in both
 * locales, like the verifikat page itself. Built-in Helvetica, like the
 * lönesammanställning: no font files to load for a one-page document, so the
 * text keeps to its character set (no arrows). Every text goes through
 * pdfTextDeep first: a negative foreign amount or a typed minus is written
 * with U+2212, which Helvetica has no glyph for (issue #1982).
 */

const styles = StyleSheet.create({
  ...ledgerTableStyles,
  page: {
    fontFamily: 'Helvetica',
    fontSize: 9,
    paddingTop: 36,
    paddingBottom: 50,
    paddingHorizontal: 40,
    color: '#1a1a1a',
  },
  header: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    marginBottom: 18,
  },
  title: {
    fontSize: 16,
    fontFamily: 'Helvetica-Bold',
    marginBottom: 4,
  },
  subtitle: {
    fontSize: 10,
    color: '#444',
    maxWidth: 300,
  },
  companyName: {
    fontSize: 11,
    fontFamily: 'Helvetica-Bold',
    textAlign: 'right' as const,
  },
  companyInfo: {
    fontSize: 8,
    color: '#666',
    marginTop: 2,
    textAlign: 'right' as const,
  },
  facts: {
    marginBottom: 16,
  },
  factRow: {
    flexDirection: 'row',
    paddingVertical: 1.5,
  },
  factLabel: {
    width: 110,
    color: '#666',
  },
  factValue: {
    flex: 1,
  },
  struck: {
    color: '#888',
    textDecoration: 'line-through',
  },
  note: {
    fontSize: 7.5,
    color: '#666',
    marginTop: 1,
  },
  colAccount: { flex: 0.7 },
  colAccountName: { flex: 2.6 },
  colText: { flex: 3 },
  colAmount: { flex: 1.3, textAlign: 'right' as const },
  listItem: {
    paddingVertical: 1.5,
  },
  footer: {
    position: 'absolute' as const,
    bottom: 24,
    left: 40,
    right: 40,
    borderTopWidth: 1,
    borderTopColor: '#e0e0e0',
    paddingTop: 5,
    fontSize: 7,
    color: '#999',
    flexDirection: 'row',
    justifyContent: 'space-between',
  },
})

const STATUS_LABEL: Partial<Record<VerifikatPdfData['status'], string>> = {
  reversed: 'Omförd',
  cancelled: 'Avbruten',
}

/** Debit and credit cells stay blank for a zero, as on a printed verifikat. */
function fmtOrBlank(amount: number): string {
  return amount === 0 ? '' : pdfAmount(amount)
}

/** "2026-03-04", the Stockholm day of a timestamp. */
function day(iso: string): string {
  const date = new Date(iso)
  return Number.isNaN(date.getTime()) ? iso.slice(0, 10) : todayIsoStockholm(date)
}

function struckText(s: VerifikatPdfStruck): string {
  if (s.imported) return s.by ? `Struken i det gamla programmet av ${s.by}` : 'Struken i det gamla programmet före importen'
  return s.by ? `Struken ${day(s.at)} av ${s.by}` : `Struken ${day(s.at)}`
}

function strikeText(s: VerifikatPdfDocumentStrike): string {
  return `Kopplingen ströks ${day(s.at)}${s.by ? ` av ${s.by}` : ''}${s.reason ? `: ${s.reason}` : ''}.`
}

/** "4010 800,00 D", as the page's Rättelsehistorik lists a line. */
function rattelseLineText(l: VerifikatPdfRattelseLine): string {
  return l.debit > 0 ? `${l.account_number} ${pdfAmount(l.debit)} D` : `${l.account_number} ${pdfAmount(l.credit)} K`
}

function Fact({ label, value }: { label: string; value: string }) {
  return (
    <View style={styles.factRow}>
      <Text style={styles.factLabel}>{label}</Text>
      <Text style={styles.factValue}>{value}</Text>
    </View>
  )
}

export function VerifikatPDF({ data: input }: { data: VerifikatPdfData }) {
  const data = pdfTextDeep(input)
  const status = STATUS_LABEL[data.status]
  const appName = getBranding().appName

  return (
    <Document title={`Verifikation ${data.voucher}`}>
      <Page size="A4" style={styles.page}>
        <View style={styles.header}>
          <View>
            <Text style={styles.title}>Verifikation {data.voucher}</Text>
            {data.description !== '' && <Text style={styles.subtitle}>{data.description}</Text>}
          </View>
          <View>
            <Text style={styles.companyName}>{data.companyName}</Text>
            {data.companyOrgNumber !== '' && <Text style={styles.companyInfo}>Org.nr {formatOrgNumberDisplay(data.companyOrgNumber)}</Text>}
          </View>
        </View>

        <View style={styles.facts}>
          <Fact label="Verifikationsnummer" value={data.voucher} />
          <Fact label="Datum" value={data.entryDate} />
          {data.postedOn && <Fact label="Bokförd" value={data.postedOn} />}
          {status && <Fact label="Status" value={status} />}
          {data.sourceVoucher && <Fact label="Nummer i det gamla programmet" value={data.sourceVoucher} />}
          {data.links.map((link) => (
            <Fact key={link} label="Hänvisning" value={link} />
          ))}
        </View>

        <View style={styles.section}>
          <Text style={styles.sectionTitle}>Kontering</Text>
          <View style={styles.headerRow} fixed>
            <Text style={[styles.headerText, styles.colAccount]}>Konto</Text>
            <Text style={[styles.headerText, styles.colAccountName]}>Kontonamn</Text>
            <Text style={[styles.headerText, styles.colText]}>Text</Text>
            <Text style={[styles.headerText, styles.colAmount]}>Debet</Text>
            <Text style={[styles.headerText, styles.colAmount]}>Kredit</Text>
          </View>
          {data.lines.map((line, i) => {
            const cell = line.struck ? styles.struck : {}
            const notes = [line.dimensions, line.foreign_amount, line.struck ? struckText(line.struck) : null].filter(
              (n): n is string => !!n,
            )
            return (
              <View key={i} style={i % 2 === 1 ? styles.rowAlt : styles.row} wrap={false}>
                <Text style={[styles.colAccount, cell]}>{line.account_number}</Text>
                <Text style={[styles.colAccountName, cell]}>{line.account_name ?? ''}</Text>
                <View style={styles.colText}>
                  {line.text && <Text style={cell}>{line.text}</Text>}
                  {notes.map((n) => (
                    <Text key={n} style={styles.note}>
                      {n}
                    </Text>
                  ))}
                </View>
                <Text style={[styles.colAmount, cell]}>{fmtOrBlank(line.debit)}</Text>
                <Text style={[styles.colAmount, cell]}>{fmtOrBlank(line.credit)}</Text>
              </View>
            )
          })}
          <View style={styles.totalRow} wrap={false}>
            <Text style={styles.colAccount}></Text>
            <Text style={styles.colAccountName}>Summa</Text>
            <Text style={styles.colText}></Text>
            <Text style={styles.colAmount}>{pdfAmount(data.totalDebit)}</Text>
            <Text style={styles.colAmount}>{pdfAmount(data.totalCredit)}</Text>
          </View>
        </View>

        {/* Not wrap={false}: a verifikat matched against hundreds of
            invoices lists more than a page holds, and react-pdf cuts an
            unbreakable block taller than a page. The title keeps its first
            item with it. */}
        <View style={styles.section}>
          <Text style={styles.sectionTitle} minPresenceAhead={30}>
            Underlag
          </Text>
          {data.documents.length === 0 && data.references.length === 0 ? (
            <Text style={styles.listItem}>Inget underlag kopplat.</Text>
          ) : (
            <>
              {data.documents.map((d, i) => (
                <View key={`d${i}`} style={styles.listItem} wrap={false}>
                  <Text style={d.struck ? styles.struck : {}}>
                    {d.fileName}
                    {d.struck ? ' (struken)' : ''}
                  </Text>
                  {d.struck && <Text style={styles.note}>{strikeText(d.struck)}</Text>}
                </View>
              ))}
              {data.references.map((r) => (
                <Text key={r} style={styles.listItem}>
                  {r}
                </Text>
              ))}
            </>
          )}
        </View>

        {data.rattelser.length > 0 && (
          <View style={styles.section}>
            <Text style={styles.sectionTitle}>Rättelsehistorik</Text>
            {data.rattelser.map((r, i) => (
              <View key={i} style={styles.listItem} wrap={false}>
                <Text>
                  {r.imported
                    ? `Från det gamla programmet (SIE)${r.by ? `, signatur ${r.by}` : ''}`
                    : `${day(r.at)}${r.by ? `, ${r.by}` : ''}`}
                  {': '}
                  {r.kind === 'metadata'
                    ? 'text/datum rättat'
                    : r.addedLines.length > 0 || r.imported
                      ? 'rader strukna och ersatta'
                      : 'rader strukna'}
                </Text>
                {r.description && (
                  <Text style={styles.note}>
                    Text ändrad från &quot;{r.description.from ?? ''}&quot; till &quot;{r.description.to ?? ''}&quot;
                  </Text>
                )}
                {r.date && (
                  <Text style={styles.note}>
                    Datum ändrat från {r.date.from ?? ''} till {r.date.to ?? ''}
                  </Text>
                )}
                {r.struckLines.map((l, j) => (
                  <Text key={`s${j}`} style={styles.note}>
                    Struken: {rattelseLineText(l)}
                  </Text>
                ))}
                {r.addedLines.map((l, j) => (
                  <Text key={`a${j}`} style={styles.note}>
                    Ny: {rattelseLineText(l)}
                  </Text>
                ))}
              </View>
            ))}
          </View>
        )}

        <View style={styles.footer} fixed>
          <Text>
            {data.companyName} · Verifikation {data.voucher} · Utskriven {day(data.generatedAt)} från {appName}
          </Text>
          <Text render={({ pageNumber, totalPages }) => `Sida ${pageNumber} av ${totalPages}`} />
        </View>
      </Page>
    </Document>
  )
}
