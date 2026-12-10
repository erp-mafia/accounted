import { Document, Page, Text, View, StyleSheet } from '@react-pdf/renderer'
import type { ArsredovisningData, StatementRow } from './types'
import { formatPdfKronor } from './pdf-format'
import { roundThousands } from '@/lib/bokslut/ixbrl/thousand-kronor'
import { pdfTextDeep } from '@/lib/pdf/number-text'
import { formatOrgNumberDisplay } from '@/lib/invariants/org-number'
import { EquitySpecificationTable } from './equity-specification-pdf'
import {
  type ArsredovisningPdfMode,
  CERTIFICATE_SIGNER,
  CERTIFICATE_SIGNER_LINE,
  draftCertificateNote,
  eSigningCertificateNote,
  PAPER_COPY_CERTIFICATION,
} from './signature-pages'
import { SignaturesPdf } from './signatures-pdf'
import { KONTROLLBALANS_FIXED_SENTENCE, printsFixedKontrollbalansSentence } from './k3-kontrollbalans'

/**
 * K3 årsredovisning PDF template (BFNAR 2012:1).
 *
 * Layout extends the K2 template with:
 *   - Kassaflödesanalys (K3 ch.7), when the report carries one
 *   - Förändring av eget kapital (ÅRL 6 kap. 2 § andra stycket, K3 6.3):
 *     in förvaltningsberättelsen by default, or as a statement of its own
 *     (K3 3.10 allows both) when the specification's placement says so.
 *
 * Page order:
 *   1. Cover
 *   2. Förvaltningsberättelse (+ flerårsöversikt + förändring av eget
 *      kapital + förslag till resultatdisposition)
 *   3. Resultaträkning
 *   4. Balansräkning
 *   5. Kassaflödesanalys
 *   6. Förändring av eget kapital, when chosen as a statement of its own
 *   7+ Noter (paginates automatically: the richer K3 note set rarely fits
 *      on one page so we let @react-pdf wrap)
 *   last. Underskrifter + Fastställelseintyg
 *
 * Styling intentionally matches arsredovisning-pdf.tsx so K2 and K3
 * documents are visually consistent for users that switch between them.
 */
const styles = StyleSheet.create({
  page: {
    paddingTop: 50,
    paddingHorizontal: 50,
    paddingBottom: 60,
    fontSize: 10,
    fontFamily: 'Helvetica',
  },
  pageHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    marginBottom: 16,
    fontSize: 8,
    color: '#555',
    borderBottomWidth: 0.5,
    borderBottomColor: '#aaa',
    paddingBottom: 6,
  },
  pageFooter: {
    position: 'absolute',
    bottom: 30,
    left: 50,
    right: 50,
    fontSize: 8,
    color: '#888',
    textAlign: 'center',
  },
  title: {
    fontSize: 24,
    fontFamily: 'Helvetica-Bold',
    marginTop: 40,
    marginBottom: 10,
  },
  subtitle: {
    fontSize: 12,
    color: '#444',
    marginBottom: 6,
  },
  k3Banner: {
    fontSize: 10,
    color: '#444',
    marginBottom: 50,
    paddingTop: 2,
  },
  sectionTitle: {
    fontSize: 13,
    fontFamily: 'Helvetica-Bold',
    marginTop: 20,
    marginBottom: 10,
  },
  paragraph: {
    marginBottom: 8,
    lineHeight: 1.4,
  },
  noteBody: {
    marginBottom: 4,
    lineHeight: 1.4,
  },
  tableHeader: {
    flexDirection: 'row',
    fontFamily: 'Helvetica-Bold',
    fontSize: 9,
    borderBottomWidth: 0.5,
    borderBottomColor: '#888',
    paddingBottom: 4,
    marginBottom: 4,
  },
  tableRow: {
    flexDirection: 'row',
    paddingVertical: 2,
  },
  tableRowTotal: {
    flexDirection: 'row',
    paddingVertical: 3,
    borderTopWidth: 0.5,
    borderTopColor: '#888',
    fontFamily: 'Helvetica-Bold',
  },
  tableRowSubtotal: {
    flexDirection: 'row',
    paddingVertical: 3,
    marginTop: 4,
    borderTopWidth: 0.5,
    borderTopColor: '#888',
    fontFamily: 'Helvetica-Bold',
  },
  colLabel: {
    flex: 1,
  },
  colLabelIndent: {
    flex: 1,
    paddingLeft: 12,
  },
  colAmount: {
    width: 100,
    textAlign: 'right',
  },
  signatureLine: {
    flexDirection: 'row',
    marginTop: 30,
    alignItems: 'flex-end',
  },
  signatureSlot: {
    flex: 1,
    marginRight: 20,
    borderBottomWidth: 0.5,
    borderBottomColor: '#333',
    paddingBottom: 2,
  },
  signatureRole: {
    width: 120,
  },
  signatureDate: {
    width: 120,
  },
  // Explains, in a draft, what a page will hold once it can be filled in.
  draftNote: {
    fontSize: 9,
    color: '#666',
    lineHeight: 1.4,
    marginBottom: 12,
  },
  draftSigner: {
    flexDirection: 'row',
    paddingVertical: 3,
  },
  reconciliationBlock: {
    marginTop: 12,
    padding: 10,
    borderWidth: 0.5,
    borderColor: '#888',
  },
  // Draft watermark: while the K3 release flag is off (k3-release.ts)
  // completeness.ts classifies every K3 report as AR-K3-DRAFT-ONLY, so the
  // rendered PDF must say so on every page, not just in a cover banner.
  // Rendered with the `fixed` prop inside PageChrome so it repeats on
  // wrap-generated continuation pages too. A released document
  // (k3_release 'final') carries none.
  draftWatermark: {
    position: 'absolute',
    top: '45%',
    left: 0,
    right: 0,
    textAlign: 'center',
    fontSize: 48,
    fontFamily: 'Helvetica-Bold',
    color: '#000',
    opacity: 0.1,
    transform: 'rotate(-45deg)',
  },
})

function fmt(amount: number): string {
  // ASCII hyphen for negatives: Helvetica/WinAnsi has no U+2212 glyph.
  return formatPdfKronor(amount)
}

/**
 * Renders ÅRL post-level statement rows (see statement-rows.ts) with a
 * jämförelseår column - mirrors the K2 template so the two documents stay
 * visually consistent.
 */
function StatementTable({
  rows,
  hasPrevious,
}: {
  rows: StatementRow[]
  hasPrevious: boolean
}) {
  return (
    <>
      {rows.map((line, i) => {
        const indentPad = (line.indent ?? 0) * 12
        if (line.is_heading) {
          return (
            <View key={i} style={styles.tableRow}>
              <Text
                style={{
                  flex: 1,
                  fontFamily: 'Helvetica-Bold',
                  paddingLeft: indentPad,
                  marginTop: 6,
                }}
              >
                {line.label}
              </Text>
            </View>
          )
        }
        return (
          <View key={i} style={line.is_total ? styles.tableRowTotal : styles.tableRow}>
            <Text style={{ flex: 1, paddingLeft: indentPad }}>{line.label}</Text>
            <Text style={styles.colAmount}>{fmt(line.current ?? 0)}</Text>
            <Text style={styles.colAmount}>{hasPrevious ? fmt(line.previous ?? 0) : ''}</Text>
          </View>
        )
      })}
    </>
  )
}

function PageChrome({
  data,
  pageLabel,
}: {
  data: ArsredovisningData
  pageLabel?: string
}) {
  return (
    <>
      <View style={styles.pageHeader} fixed>
        <Text>
          {data.company.name} · {formatOrgNumberDisplay(data.company.org_number)}
        </Text>
        <Text>Årsredovisning {data.fiscal_period.name}</Text>
      </View>
      <Text style={styles.pageFooter} fixed>
        {pageLabel ?? ''}
      </Text>
      {data.k3_release !== 'final' && (
        <Text style={styles.draftWatermark} fixed>
          GRANSKNINGSUTKAST
        </Text>
      )}
    </>
  )
}

/**
 * @param mode 'signing' for a version locked for signature (blank lines to
 *   fill in by hand), 'draft' otherwise: see signature-pages.ts. A K3
 *   document can be locked only once K3 is released (k3-release.ts).
 */
export function ArsredovisningK3PDF({
  data: reportData,
  mode = 'draft',
}: {
  data: ArsredovisningData
  mode?: ArsredovisningPdfMode
}) {
  // As in the K2 template: the typed texts are made safe for Helvetica
  // (no U+2212 glyph) once, where the data enters (crm#1887).
  const data = pdfTextDeep(reportData)
  // The year's choice to state the flerårsöversikt in thousands of kronor:
  // the figures the iXBRL document tags (roundThousands), so the two agree.
  const overviewTkr = data.forvaltningsberattelse.flerarsoversikt_tkr === true
  const overviewAmount = (kronor: number) => fmt(overviewTkr ? roundThousands(kronor) : kronor)
  const agmDispositionDecision =
    data.forvaltningsberattelse.agm_disposition_outcome === 'proposal_approved'
      ? `Årsstämman beslutade att godkänna styrelsens förslag: ${data.forvaltningsberattelse.resultatdisposition}`
      : data.forvaltningsberattelse.agm_disposition_outcome === 'alternative_decision'
        ? data.forvaltningsberattelse.agm_disposition_decision
        : null
  return (
    <Document>
      {/* Cover */}
      <Page size="A4" style={styles.page}>
        <PageChrome data={data} pageLabel="Försättssida" />
        <View>
          <Text style={styles.title}>Årsredovisning</Text>
          <Text style={styles.subtitle}>
            för räkenskapsåret {data.fiscal_period.period_start} till {data.fiscal_period.period_end}
          </Text>
          <Text style={styles.k3Banner}>Upprättad enligt K3 (BFNAR 2012:1)</Text>
          <Text style={styles.paragraph}>{data.company.name}</Text>
          <Text style={styles.paragraph}>Organisationsnummer: {formatOrgNumberDisplay(data.company.org_number)}</Text>
          {data.company.registered_office && (
            <Text style={styles.paragraph}>Säte: {data.company.registered_office}</Text>
          )}
        </View>
      </Page>

      {/* Förvaltningsberättelse */}
      <Page size="A4" style={styles.page}>
        <PageChrome data={data} pageLabel="Förvaltningsberättelse" />
        <Text style={styles.sectionTitle}>Förvaltningsberättelse</Text>

        {/* The taxonomy's heading (VerksamhetenAbstract), as the iXBRL document prints it. */}
        <Text style={styles.sectionTitle}>Verksamheten</Text>
        <Text style={styles.paragraph}>{data.forvaltningsberattelse.description}</Text>

        <Text style={styles.sectionTitle}>Väsentliga händelser under räkenskapsåret</Text>
        <Text style={styles.paragraph}>{data.forvaltningsberattelse.important_events}</Text>

        {(data.k3_forvaltningsberattelse ?? []).map((item) => (
          <View key={item.concept ?? item.heading}>
            <Text style={styles.sectionTitle}>{item.heading}</Text>
            <Text style={styles.paragraph}>{item.text}</Text>
          </View>
        ))}

        {printsFixedKontrollbalansSentence(
          data.forvaltningsberattelse.kontrollbalans_required,
          data.k3_forvaltningsberattelse,
        ) && (
          <>
            <Text style={styles.sectionTitle}>Kontrollbalansräkning</Text>
            <Text style={styles.paragraph}>{KONTROLLBALANS_FIXED_SENTENCE}</Text>
          </>
        )}

        <Text style={styles.sectionTitle}>Flerårsöversikt ({overviewTkr ? 'tkr' : 'kr'})</Text>
        <View style={styles.tableHeader}>
          <Text style={styles.colLabel}>År</Text>
          <Text style={styles.colAmount}>Nettoomsättning</Text>
          <Text style={styles.colAmount}>Resultat e.fin.poster</Text>
          <Text style={styles.colAmount}>Soliditet (%)</Text>
        </View>
        {data.forvaltningsberattelse.flerarsoversikt.map((row) => (
          <View key={row.year} style={styles.tableRow}>
            <Text style={styles.colLabel}>{row.year}</Text>
            <Text style={styles.colAmount}>{overviewAmount(row.net_revenue)}</Text>
            <Text style={styles.colAmount}>{overviewAmount(row.result_after_financial)}</Text>
            <Text style={styles.colAmount}>
              {row.soliditet_pct === null ? '-' : row.soliditet_pct.toFixed(1)}
            </Text>
          </View>
        ))}

        {data.equity_specification?.placement === 'management_report' && (
          <>
            <Text style={styles.sectionTitle}>Förändring av eget kapital (kr)</Text>
            <EquitySpecificationTable year={data.equity_specification.current} framework={data.equity_specification.row_labels} />
            {data.equity_specification.comment && <Text style={styles.paragraph}>{data.equity_specification.comment}</Text>}
          </>
        )}

        <Text style={styles.sectionTitle}>Förslag till resultatdisposition</Text>
        <Text style={styles.paragraph}>{data.forvaltningsberattelse.resultatdisposition}</Text>
        {[
          ['Balanserat resultat', data.forvaltningsberattelse.resultatdisposition_amounts.retained_earnings],
          ['Fri överkursfond', data.forvaltningsberattelse.resultatdisposition_amounts.share_premium_reserve],
          ['Årets resultat', data.forvaltningsberattelse.resultatdisposition_amounts.current_year_result],
          ['Summa till årsstämmans förfogande', data.forvaltningsberattelse.resultatdisposition_amounts.total],
          ['Föreslagen utdelning', -data.forvaltningsberattelse.resultatdisposition_amounts.proposed_dividend],
          ['Balanseras i ny räkning', data.forvaltningsberattelse.resultatdisposition_amounts.carried_forward],
        ].map(([label, amount], index) => (
          <View
            key={String(label)}
            style={index === 3 || index === 5 ? styles.tableRowTotal : styles.tableRow}
          >
            <Text style={styles.colLabel}>{label}</Text>
            <Text style={styles.colAmount}>{fmt(Number(amount))}</Text>
          </View>
        ))}
      </Page>

      {/* Resultaträkning - ÅRL post level, no account numbers. */}
      <Page size="A4" style={styles.page} wrap>
        <PageChrome data={data} pageLabel="Resultaträkning" />
        <Text style={styles.sectionTitle}>Resultaträkning (kr)</Text>
        <View style={styles.tableHeader}>
          <Text style={styles.colLabel}>Post</Text>
          <Text style={styles.colAmount}>{data.fiscal_period.name}</Text>
          <Text style={styles.colAmount}>{data.previous_period?.name ?? ''}</Text>
        </View>
        <StatementTable rows={data.resultatrakning} hasPrevious={data.previous_period !== null} />
      </Page>

      {/* Balansräkning - ÅRL post level, no account numbers. */}
      <Page size="A4" style={styles.page} wrap>
        <PageChrome data={data} pageLabel="Balansräkning" />
        <Text style={styles.sectionTitle}>Tillgångar (kr)</Text>
        <View style={styles.tableHeader}>
          <Text style={styles.colLabel}>Post</Text>
          <Text style={styles.colAmount}>{data.fiscal_period.period_end}</Text>
          <Text style={styles.colAmount}>{data.previous_period?.period_end ?? ''}</Text>
        </View>
        <StatementTable
          rows={data.balansrakning.assets}
          hasPrevious={data.previous_period !== null}
        />

        <Text style={styles.sectionTitle}>Eget kapital och skulder (kr)</Text>
        <StatementTable
          rows={data.balansrakning.equity_liabilities}
          hasPrevious={data.previous_period !== null}
        />
      </Page>

      {/* Kassaflödesanalys: K3 only. Rendered as a flat list of rows so the
          page is laid out consistently with the other statements in this
          template. */}
      {data.kassaflodesanalys && (
        <Page size="A4" style={styles.page}>
          <PageChrome data={data} pageLabel="Kassaflödesanalys" />
          <Text style={styles.sectionTitle}>Kassaflödesanalys (kr)</Text>
          <Text style={[styles.paragraph, { fontSize: 9, color: '#666' }]}>
            Indirekt metod enligt BFNAR 2012:1 kap 7.
          </Text>

          <Text style={styles.sectionTitle}>Den löpande verksamheten</Text>
          <View style={styles.tableRow}>
            <Text style={styles.colLabel}>Resultat efter finansiella poster</Text>
            <Text style={styles.colAmount}>
              {fmt(data.kassaflodesanalys.lopande.resultat_efter_finansiella_poster)}
            </Text>
          </View>
          <View style={styles.tableRow}>
            <Text style={styles.colLabel}>Justeringar för avskrivningar</Text>
            <Text style={styles.colAmount}>
              {fmt(data.kassaflodesanalys.lopande.avskrivningar)}
            </Text>
          </View>
          <View style={styles.tableRow}>
            <Text style={styles.colLabel}>Övriga ej-kassaflödespåverkande poster</Text>
            <Text style={styles.colAmount}>
              {fmt(data.kassaflodesanalys.lopande.ovriga_ej_kassaflodesposter)}
            </Text>
          </View>
          <View style={styles.tableRow}>
            <Text style={styles.colLabel}>Förändring av kortfristiga fordringar</Text>
            <Text style={styles.colAmount}>
              {fmt(data.kassaflodesanalys.lopande.delta_kortfristiga_fordringar)}
            </Text>
          </View>
          <View style={styles.tableRow}>
            <Text style={styles.colLabel}>Förändring av varulager</Text>
            <Text style={styles.colAmount}>
              {fmt(data.kassaflodesanalys.lopande.delta_varulager)}
            </Text>
          </View>
          <View style={styles.tableRow}>
            <Text style={styles.colLabel}>Förändring av kortfristiga skulder</Text>
            <Text style={styles.colAmount}>
              {fmt(data.kassaflodesanalys.lopande.delta_kortfristiga_skulder)}
            </Text>
          </View>
          <View style={styles.tableRow}>
            <Text style={styles.colLabel}>Betald inkomstskatt</Text>
            <Text style={styles.colAmount}>
              {fmt(data.kassaflodesanalys.lopande.skatt_betald)}
            </Text>
          </View>
          {data.kassaflodesanalys.lopande.koncernbidrag !== 0 && (
            <View style={styles.tableRow}>
              <Text style={styles.colLabel}>Koncernbidrag</Text>
              <Text style={styles.colAmount}>
                {fmt(data.kassaflodesanalys.lopande.koncernbidrag)}
              </Text>
            </View>
          )}
          {data.kassaflodesanalys.lopande.ovriga_poster !== 0 && (
            <View style={styles.tableRow}>
              <Text style={styles.colLabel}>
                Övriga poster (konto {data.kassaflodesanalys.unclassified_accounts.join(', ')})
              </Text>
              <Text style={styles.colAmount}>
                {fmt(data.kassaflodesanalys.lopande.ovriga_poster)}
              </Text>
            </View>
          )}
          <View style={styles.tableRowSubtotal}>
            <Text style={styles.colLabel}>Kassaflöde från den löpande verksamheten</Text>
            <Text style={styles.colAmount}>{fmt(data.kassaflodesanalys.lopande.total)}</Text>
          </View>

          <Text style={styles.sectionTitle}>Investeringsverksamheten</Text>
          <View style={styles.tableRow}>
            <Text style={styles.colLabel}>Förvärv av anläggningstillgångar</Text>
            <Text style={styles.colAmount}>
              {fmt(data.kassaflodesanalys.investerings.forvarv_anlaggningar)}
            </Text>
          </View>
          <View style={styles.tableRow}>
            <Text style={styles.colLabel}>Avyttring av anläggningstillgångar</Text>
            <Text style={styles.colAmount}>
              {fmt(data.kassaflodesanalys.investerings.avyttring_anlaggningar)}
            </Text>
          </View>
          {data.kassaflodesanalys.investerings.kortfristiga_placeringar !== 0 && (
            <View style={styles.tableRow}>
              <Text style={styles.colLabel}>Förändring av kortfristiga placeringar</Text>
              <Text style={styles.colAmount}>
                {fmt(data.kassaflodesanalys.investerings.kortfristiga_placeringar)}
              </Text>
            </View>
          )}
          <View style={styles.tableRowSubtotal}>
            <Text style={styles.colLabel}>Kassaflöde från investeringsverksamheten</Text>
            <Text style={styles.colAmount}>
              {fmt(data.kassaflodesanalys.investerings.total)}
            </Text>
          </View>

          <Text style={styles.sectionTitle}>Finansieringsverksamheten</Text>
          <View style={styles.tableRow}>
            <Text style={styles.colLabel}>Förändring av lån</Text>
            <Text style={styles.colAmount}>
              {fmt(data.kassaflodesanalys.finansierings.delta_lan)}
            </Text>
          </View>
          <View style={styles.tableRow}>
            <Text style={styles.colLabel}>Utdelningar till ägare</Text>
            <Text style={styles.colAmount}>
              {fmt(data.kassaflodesanalys.finansierings.utdelningar)}
            </Text>
          </View>
          <View style={styles.tableRow}>
            <Text style={styles.colLabel}>Nyemission</Text>
            <Text style={styles.colAmount}>
              {fmt(data.kassaflodesanalys.finansierings.nyemission)}
            </Text>
          </View>
          <View style={styles.tableRow}>
            <Text style={styles.colLabel}>Erhållna aktieägartillskott</Text>
            <Text style={styles.colAmount}>
              {fmt(data.kassaflodesanalys.finansierings.erhallna_aktieagartillskott)}
            </Text>
          </View>
          <View style={styles.tableRowSubtotal}>
            <Text style={styles.colLabel}>Kassaflöde från finansieringsverksamheten</Text>
            <Text style={styles.colAmount}>
              {fmt(data.kassaflodesanalys.finansierings.total)}
            </Text>
          </View>

          <View style={styles.tableRowTotal}>
            <Text style={styles.colLabel}>Årets kassaflöde</Text>
            <Text style={styles.colAmount}>{fmt(data.kassaflodesanalys.total_cash_flow)}</Text>
          </View>

          <View style={styles.reconciliationBlock}>
            <Text style={{ fontFamily: 'Helvetica-Bold', marginBottom: 4 }}>
              Avstämning mot likvida medel (19xx)
            </Text>
            <View style={styles.tableRow}>
              <Text style={styles.colLabel}>Ingående saldo</Text>
              <Text style={styles.colAmount}>
                {fmt(data.kassaflodesanalys.reconciliation.opening_cash_1xxx)}
              </Text>
            </View>
            <View style={styles.tableRow}>
              <Text style={styles.colLabel}>Utgående saldo</Text>
              <Text style={styles.colAmount}>
                {fmt(data.kassaflodesanalys.reconciliation.closing_cash_1xxx)}
              </Text>
            </View>
            <View style={styles.tableRow}>
              <Text style={styles.colLabel}>Faktisk förändring</Text>
              <Text style={styles.colAmount}>
                {fmt(data.kassaflodesanalys.reconciliation.delta_actual)}
              </Text>
            </View>
            {!data.kassaflodesanalys.reconciliation.is_reconciled && (
              <View style={styles.tableRow}>
                <Text style={[styles.colLabel, { color: '#b91c1c' }]}>
                  Avvikelse: kontrollera bokföringen
                </Text>
                <Text style={[styles.colAmount, { color: '#b91c1c' }]}>
                  {fmt(data.kassaflodesanalys.reconciliation.mismatch_amount)}
                </Text>
              </View>
            )}
          </View>
        </Page>
      )}

      {/* Förändring av eget kapital as a statement of its own: both years. */}
      {data.equity_specification?.placement === 'separate_statement' && (
        <Page size="A4" style={styles.page}>
          <PageChrome data={data} pageLabel="Förändring av eget kapital" />
          <Text style={styles.sectionTitle}>Förändring av eget kapital (kr)</Text>
          {data.equity_specification.previous && (
            <EquitySpecificationTable
              year={data.equity_specification.previous}
              caption={data.equity_specification.previous.name}
              framework={data.equity_specification.row_labels}
            />
          )}
          <EquitySpecificationTable
            year={data.equity_specification.current}
            caption={data.equity_specification.current.name}
            framework={data.equity_specification.row_labels}
          />
          {data.equity_specification.comment && <Text style={styles.paragraph}>{data.equity_specification.comment}</Text>}
        </Page>
      )}

      {/* A version saved before the specification: its statement as stored. */}
      {!data.equity_specification && data.equity_changes_statement && (
        <Page size="A4" style={styles.page}>
          <PageChrome data={data} pageLabel="Förändring av eget kapital" />
          <Text style={styles.sectionTitle}>Förändring av eget kapital (kr)</Text>
          {data.equity_changes_statement.rows.map((row, i) => {
            // Heuristic: "Summa" rows are subtotals/totals; render them
            // with the totals style so the layout reads like a financial
            // statement.
            const isTotal = row.label.startsWith('Summa')
            return (
              <View
                key={i}
                style={isTotal ? styles.tableRowTotal : styles.tableRow}
              >
                <Text style={styles.colLabel}>{row.label}</Text>
                <Text style={styles.colAmount}>{fmt(row.amount)}</Text>
              </View>
            )
          })}
        </Page>
      )}

      {/* Noter */}
      <Page size="A4" style={styles.page} wrap>
        <PageChrome data={data} pageLabel="Noter" />
        <Text style={styles.sectionTitle}>Noter</Text>
        {data.noter.map((note) => (
          <View key={note.number} style={{ marginBottom: 16 }} wrap>
            <Text style={{ fontFamily: 'Helvetica-Bold', marginBottom: 4 }}>
              Not {note.number}: {note.title}
            </Text>
            <Text style={styles.noteBody}>{note.body}</Text>
          </View>
        ))}
      </Page>

      {/* Underskrifter: blank lines only in a version locked for
          signature; a draft prints who is registered and a note
          (signature-pages.ts). */}
      <Page size="A4" style={styles.page}>
        <PageChrome data={data} pageLabel="Underskrifter" />
        <Text style={styles.sectionTitle}>Underskrifter</Text>
        <SignaturesPdf data={data} mode={mode} styles={styles} />
      </Page>

      {/*
        Fastställelseintyg: mirrors the K2 template. K3 documents face the
        same Bolagsverket filing requirement (ÅRL 8 kap 3 §) and the same
        signer rule: a styrelseledamot or the verkställande direktör
        (CERTIFICATE_SIGNER). A draft prints the text only once the AGM date
        is recorded, never a blank line.
      */}
      <Page size="A4" style={styles.page}>
        <PageChrome data={data} pageLabel="Fastställelseintyg" />
        <Text style={styles.sectionTitle}>Fastställelseintyg</Text>
        {mode === 'draft' && <Text style={styles.draftNote}>{draftCertificateNote('årsstämman')}</Text>}
        {mode === 'e_signing' && <Text style={styles.draftNote}>{eSigningCertificateNote('årsstämman')}</Text>}
        {(mode === 'signing' || data.forvaltningsberattelse.agm_date) && (
          <>
            <Text style={styles.paragraph}>
              Undertecknad {CERTIFICATE_SIGNER}, närvarande vid årsstämman, intygar härmed
              att resultaträkningen och balansräkningen har fastställts på årsstämma
              den {data.forvaltningsberattelse.agm_date ?? '____________________'} och
              att årsstämman beslutade om disposition av bolagets resultat i enlighet
              med vad som anges nedan.
            </Text>
            {mode === 'signing' && <Text style={styles.paragraph}>{PAPER_COPY_CERTIFICATION}</Text>}
            <Text style={styles.paragraph}>
              Jag intygar också att årsredovisningen ger en rättvisande bild av
              företagets ställning och resultat samt att förvaltningsberättelsen ger
              en rättvisande översikt över utvecklingen av företagets verksamhet,
              ställning och resultat.
            </Text>
            <Text style={styles.sectionTitle}>Stämmans beslut om resultatdisposition</Text>
            <Text style={styles.paragraph}>
              {agmDispositionDecision ?? 'Årsstämmans beslut har ännu inte registrerats.'}
            </Text>
          </>
        )}
        {mode === 'signing' && (
          <>
            <View style={styles.signatureLine}>
              <View style={styles.signatureSlot}>
                <Text> </Text>
              </View>
              <Text style={{ width: 260 }}>{CERTIFICATE_SIGNER_LINE}</Text>
            </View>
            <Text style={[styles.paragraph, { marginTop: 30, fontSize: 9, color: '#666' }]}>
              {data.company.registered_office ? `${data.company.registered_office}, ` : ''}
              datum: {data.forvaltningsberattelse.agm_date ?? '____________________'}
            </Text>
          </>
        )}
      </Page>
    </Document>
  )
}
