import type { PdfCompany } from '../pdf-data'

/**
 * What each recipient of a kontrolluppgift is told: SFL 34 kap. 3 § "Den som
 * är skyldig att lämna kontrolluppgift enligt 15-22 kap. och 22 c kap. ska
 * senast den 31 januari året närmast efter det år som kontrolluppgiften
 * gäller informera den som uppgiften avser om de uppgifter som lämnas i
 * kontrolluppgiften."
 *
 * One page per recipient, with the fields the KU31 or KU20 file states for
 * them, so the company can hand or send each page on. Masked identity only:
 * the recipient knows their own personnummer, and the page may be printed or
 * mailed. Swedish only, like every document for Skatteverket. Pure: the PDF
 * is ku-statements-pdf.tsx, apart so that ku31.ts and ku20.ts never load
 * @react-pdf/renderer.
 */

export interface KuStatementField {
  /** Skatteverket's field code (fältkod), e.g. "574". */
  code: string
  label: string
  value: string
}

export interface KuStatement {
  form: 'KU31' | 'KU20'
  income_year: number
  recipient_name: string
  /** Masked personnummer, never the full one. */
  recipient_identity: string | null
  fields: KuStatementField[]
}

export interface KuStatementsPdfData {
  company: PdfCompany
  statements: KuStatement[]
  generated_at: string
}

const KR = new Intl.NumberFormat('sv-SE', { maximumFractionDigits: 0 })

/** Whole kronor as the file states them, with Swedish grouping. */
function kronor(n: number): string {
  return `${KR.format(n).replace(/\s/g, ' ')} kr`
}

/**
 * The KU31 page for each recipient the file reports: 574, and 061 or 062.
 * The labels are Skatteverket's own ("Kontrolluppgift om utdelning m.m. på
 * delägarrätt (KU31)"), so a närstående is not called a delägare.
 */
export function ku31Statements(input: {
  income_year: number
  famansforetag: boolean
  recipients: Array<{ name: string; identity: string | null; reported_amount: number; reported: boolean }>
}): KuStatement[] {
  return input.recipients
    .filter((r) => r.reported)
    .map((r) => ({
      form: 'KU31',
      income_year: input.income_year,
      recipient_name: r.name,
      recipient_identity: r.identity,
      fields: [
        { code: '203', label: 'Inkomstår', value: String(input.income_year) },
        { code: '574', label: 'Utdelning, bruttobelopp', value: kronor(r.reported_amount) },
        input.famansforetag
          ? { code: '061', label: 'Inkomsttagaren är delägare, närstående (m.fl.) i fåmansföretag', value: 'Ja' }
          : { code: '062', label: 'Inkomsttagaren är delägare i onoterat företag som inte är fåmansföretag', value: 'Ja' },
      ],
    }))
}

/**
 * The KU20 page for each recipient, with the fields the file states for
 * them: 503, 001 only when tax was withheld, and 061 only for a delägare or
 * närstående (ku20-xml.ts writes neither otherwise). Skatteverket's labels
 * ("Kontrolluppgift om ränteutgift (KU25) och ränteinkomst (KU20)").
 */
export function ku20Statements(input: {
  income_year: number
  recipients: Array<{ name: string; identity: string | null; reported_interest: number; reported_tax: number; delagare: boolean }>
}): KuStatement[] {
  return input.recipients.map((r) => ({
    form: 'KU20',
    income_year: input.income_year,
    recipient_name: r.name,
    recipient_identity: r.identity,
    fields: [
      { code: '203', label: 'Inkomstår', value: String(input.income_year) },
      { code: '503', label: 'Ränteinkomst, ej konto', value: kronor(r.reported_interest) },
      ...(r.reported_tax > 0 ? [{ code: '001', label: 'Avdragen skatt', value: kronor(r.reported_tax) }] : []),
      ...(r.delagare ? [{ code: '061', label: 'Delägare m.fl. i fåmansföretag eller fåmansägt handelsbolag', value: 'Ja' }] : []),
    ],
  }))
}
