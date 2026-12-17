/**
 * A PAXml file's personnel register (<personal>) as the table the employee
 * register import reads: one header row in the words the column detector
 * knows, one row per <person>. Fortnox Lön exports its employees this way
 * (Lön > Export > PAXml, "LONIN.pax"), and it has no Excel export of them, so
 * a customer leaving Fortnox otherwise types every employee in by hand.
 *
 * Only the converter lives here: the cells then go through the same parser,
 * schema and duplicate checks as an Excel or CSV row (parser.ts), so a PAXml
 * row fails with the sentence a typed form would.
 *
 * Read per person (PAXml 2.x, www.paxml.se): anstid and persnr (attributes),
 * fornamn, efternamn, postadress, postnr, ort, mobiltelefon, arbetstelefon,
 * hemtelefon, epostarb, eposthem, personaltyp (ARB/TJM), anstdatum, avgdatum,
 * lonform (MÅN/TIM), manlon, timlon, skattetabell, skattekolumn, bankclearing
 * and bankkonto (a Swedbank account in the payment form Fortnox writes is
 * read back: clearingAndAccountFromPaymentForm). Not read: anstform
 * (tillsvidare, provanställning, visstid: the employee has no such field),
 * befattning, kategori and extraadress.
 *
 * A person whose avgdatum has passed has left: the row is left out and
 * counted, so a former employee is never added to the next pay run. A later
 * avgdatum (a fixed term, a notice period) comes in as the Slutdatum.
 */
import { clearingAndAccountFromPaymentForm } from '@/lib/bankgiro/domestic-account'
import { isPaxml } from '@/lib/salary/pay-import/paxml'
import { decodeFileContent } from '@/lib/import/shared/encoding'
import { extractElements, extractTextContent, plainXml, stripNamespacePrefixes } from '@/lib/xml/read'

/** The header row: each label is one the employee column detector claims for its field. */
export const PAXML_EMPLOYEE_HEADERS = [
  'Anställningsnummer',
  'Personnummer',
  'Förnamn',
  'Efternamn',
  'Personalkategori',
  'Anställningsdatum',
  'Slutdatum',
  'Löneform',
  'Månadslön',
  'Timlön',
  'Skattetabell',
  'Skattekolumn',
  'Clearingnummer',
  'Kontonummer',
  'E-post',
  'Telefon',
  'Adress',
  'Postnummer',
  'Ort',
] as const

export interface PaxmlEmployeeTable {
  sheetName: string
  /** The header row first, then one row per person still employed. */
  rawData: string[][]
  /** People left out because their avgdatum has passed. */
  ended: number
}

/** The file names a PAXml personnel file arrives under. */
export const PAXML_EMPLOYEE_EXTENSIONS: readonly string[] = ['.pax', '.xml']

/**
 * Whether the text is a PAXml document that lists people by personnummer
 * (<person persnr="...">): a personnel register, not only a time file.
 */
export function isPaxmlPersonnelText(text: string): boolean {
  return isPaxml(text) && /<(?:[\w.-]+:)?person\b[^>]*\spersnr\s*=/i.test(text)
}

/** Whether the file is a PAXml personnel register under a PAXml file name. */
export function isPaxmlPersonnelFile(buffer: ArrayBuffer, filename: string): boolean {
  const name = filename.toLowerCase()
  const ext = name.includes('.') ? name.slice(name.lastIndexOf('.')) : ''
  if (!PAXML_EMPLOYEE_EXTENSIONS.includes(ext)) return false
  return isPaxmlPersonnelText(decodeFileContent(buffer))
}

/** An attribute of an element's start tag. */
function attribute(element: string, name: string): string {
  const startTag = element.match(/^<[^>]*>/)?.[0] ?? ''
  const match = startTag.match(new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i'))
  return (match?.[1] ?? match?.[2] ?? '').trim()
}

/** A child element's text, or ''. */
function child(element: string, tag: string): string {
  return extractTextContent(element, tag) ?? ''
}

/** personaltyp: ARB and TJM as the words the parser reads; anything else as written. */
function personnelCategory(value: string): string {
  const upper = value.toUpperCase()
  if (upper === 'ARB') return 'arbetare'
  if (upper === 'TJM') return 'tjänsteman'
  return value
}

/** lonform: MÅN and TIM as the words the parser reads; anything else as written. */
function salaryForm(value: string): string {
  const upper = value.toUpperCase()
  if (upper === 'MÅN' || upper === 'MAN') return 'månadslön'
  if (upper === 'TIM') return 'timlön'
  return value
}

/**
 * xs:decimal as a Swedish amount cell ("12345.50" becomes "12345,50"), so the
 * parser never reads the dot as a thousands separator.
 */
function amount(value: string): string {
  return /^-?\d+\.\d+$/.test(value) ? value.replace('.', ',') : value
}

/** A table number written as a decimal ("34.00") as the whole number it is. */
function wholeNumber(value: string): string {
  const match = value.match(/^(\d+)(?:[.,]0+)?$/)
  return match ? match[1] : value
}

/**
 * Convert a PAXml file's <personal> into the employee import's table. `today`
 * (YYYY-MM-DD) decides who has left.
 */
export function paxmlEmployeeTable(buffer: ArrayBuffer, today: string): PaxmlEmployeeTable {
  const xml = plainXml(stripNamespacePrefixes(decodeFileContent(buffer)))
  const rows: string[][] = [[...PAXML_EMPLOYEE_HEADERS]]
  let ended = 0
  for (const person of extractElements(xml, 'person')) {
    const left = child(person, 'avgdatum').slice(0, 10)
    if (left && left < today) {
      ended++
      continue
    }
    const bank = clearingAndAccountFromPaymentForm(child(person, 'bankclearing'), child(person, 'bankkonto'))
    rows.push([
      attribute(person, 'anstid'),
      attribute(person, 'persnr'),
      child(person, 'fornamn'),
      child(person, 'efternamn'),
      personnelCategory(child(person, 'personaltyp')),
      child(person, 'anstdatum').slice(0, 10),
      left,
      salaryForm(child(person, 'lonform')),
      amount(child(person, 'manlon')),
      amount(child(person, 'timlon')),
      wholeNumber(child(person, 'skattetabell')),
      wholeNumber(child(person, 'skattekolumn')),
      bank.clearing,
      bank.account,
      child(person, 'epostarb') || child(person, 'eposthem'),
      child(person, 'mobiltelefon') || child(person, 'arbetstelefon') || child(person, 'hemtelefon'),
      child(person, 'postadress'),
      child(person, 'postnr'),
      child(person, 'ort'),
    ])
  }
  return { sheetName: 'PAXml', rawData: rows, ended }
}
