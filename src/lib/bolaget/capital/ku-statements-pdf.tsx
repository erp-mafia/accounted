import { Document, Page, Text, View, StyleSheet, renderToBuffer } from '@react-pdf/renderer'
import { Footer, Header } from '../pdf'
import { companyLine } from '../pdf-data'
import type { KuStatement, KuStatementsPdfData } from './ku-statements'

/**
 * The recipients' pages as one PDF, a page per recipient (ku-statements.ts
 * builds them). Apart from the builders so that ku31.ts and ku20.ts, which
 * build the pages, never load @react-pdf/renderer.
 */

const FORM_TITLE: Record<KuStatement['form'], string> = {
  KU31: 'Kontrolluppgift om utdelning (KU31)',
  KU20: 'Kontrolluppgift om ränteinkomst (KU20)',
}

const styles = StyleSheet.create({
  page: { paddingTop: 40, paddingHorizontal: 40, paddingBottom: 56, fontSize: 10, fontFamily: 'Helvetica' },
  title: { fontSize: 16, fontFamily: 'Helvetica-Bold', marginBottom: 4 },
  subtitle: { fontSize: 11, marginBottom: 14 },
  para: { marginBottom: 10, lineHeight: 1.4 },
  headRow: { flexDirection: 'row', borderBottomWidth: 0.75, borderBottomColor: '#555', paddingBottom: 3, fontFamily: 'Helvetica-Bold' },
  row: { flexDirection: 'row', borderBottomWidth: 0.25, borderBottomColor: '#ccc', paddingVertical: 4 },
  small: { fontSize: 8, color: '#555', marginTop: 12 },
})

export function KuStatementsPDF({ data }: { data: KuStatementsPdfData }) {
  const payer = companyLine(data.company)
  return (
    <Document title={`Information om kontrolluppgifter ${data.statements[0]?.income_year ?? ''}`} author={data.company.name}>
      {data.statements.map((statement, index) => (
        <Page key={index} size="A4" style={styles.page}>
          <Header left={payer} right={`Inkomstår ${statement.income_year}`} />
          <Text style={styles.title}>{FORM_TITLE[statement.form]}, inkomstår {statement.income_year}</Text>
          <Text style={styles.subtitle}>
            Till {statement.recipient_name}
            {statement.recipient_identity ? `, ${statement.recipient_identity}` : ''}
          </Text>
          <Text style={styles.para}>
            {payer} lämnar följande kontrolluppgift om dig till Skatteverket för inkomstår {statement.income_year}. Den som lämnar
            kontrolluppgift ska senast den 31 januari året efter informera den som uppgiften gäller om vad den innehåller (34 kap. 3 §
            skatteförfarandelagen).
          </Text>
          <View style={styles.headRow}>
            <Text style={{ width: '14%' }}>Fält</Text>
            <Text style={{ width: '56%' }}>Uppgift</Text>
            <Text style={{ width: '30%', textAlign: 'right' }}>Belopp eller svar</Text>
          </View>
          {statement.fields.map((field) => (
            <View key={field.code} style={styles.row}>
              <Text style={{ width: '14%' }}>{field.code}</Text>
              <Text style={{ width: '56%' }}>{field.label}</Text>
              <Text style={{ width: '30%', textAlign: 'right' }}>{field.value}</Text>
            </View>
          ))}
          <Text style={styles.small}>Upprättad {data.generated_at}.</Text>
          <Footer text={`${FORM_TITLE[statement.form]}, information till mottagaren`} />
        </Page>
      ))}
    </Document>
  )
}

export function renderKuStatementsPdf(data: KuStatementsPdfData): Promise<Buffer> {
  return renderToBuffer(KuStatementsPDF({ data }))
}
