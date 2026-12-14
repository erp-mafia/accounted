import { IncomeTaxXbrlRefusedError } from './ink2-xbrl'
import type { IncomeTaxForm } from './element-map'

/**
 * The deklarationspaket of Skatteverket's API Inkomstdeklaration 2-4: the
 * instance in a folder "reports", the folder in a main folder, zipped and
 * base64-encoded (Utvecklarportalen, Inkomstdeklaration 2-4, Exempel,
 * "Mappstruktur för operation Lämna inkomstdeklaration"):
 *
 *   "1. Skapa en mapp med namnet ”reports”. Mappens namn "reports" behöver
 *    skrivas med gemener (små bokstäver)."
 *   "3. Spara alla xbrl-instansfiler med filändelsen .xbrl"
 *   "4. Spara mappen "reports" i en huvudmapp med valfritt namn."
 *   "5. Komprimera huvudmappen till en zip-fil. Se till att den är
 *    base-64-kodad."
 *
 * The main folder is named after the form, so an INK2 is
 * ink2/reports/ink2.xbrl, as the page's own example has
 * "huvudmapp_reports > reports > ink2.xbrl". The instance is UTF-8
 * ("Teckenkodning UTF-8", Tjänstebeskrivning Inkomstdeklaration 2-4 v1.04,
 * 5.4). Skatteverket keeps at most "1 MB (= 1 048 546 tecken)" (2.3), counted
 * here on the base64 text that is sent, the larger of the two readings.
 *
 * The zip is the same bytes for the same instance: every entry carries one
 * fixed date, so the sha256 of a package says whether the underlag in eget
 * utrymme is still today's declaration.
 */

export const INCOME_TAX_PACKAGE_MAX_CHARACTERS = 1_048_546

/** The DOS epoch, stamped on every entry so the package depends on the instance alone. */
const ENTRY_DATE = new Date(Date.UTC(1980, 0, 1))

const FORMS: readonly IncomeTaxForm[] = ['INK2', 'INK3']

export interface IncomeTaxPackage {
  /** The zip, base64: the request's deklarationspaket. */
  base64: string
  /** The zip's size in bytes. */
  byteLength: number
}

export async function buildIncomeTaxPackage(input: { form: IncomeTaxForm; xbrl: string }): Promise<IncomeTaxPackage> {
  if (!FORMS.includes(input.form)) throw new Error(`No deklarationspaket for the form ${String(input.form)}`)
  if (input.xbrl.trim() === '') throw new Error('No XBRL instance to package')
  const folder = input.form.toLowerCase()
  const { default: JSZip } = await import('jszip')
  const zip = new JSZip()
  zip.file(`${folder}/`, null, { dir: true, date: ENTRY_DATE })
  zip.file(`${folder}/reports/`, null, { dir: true, date: ENTRY_DATE })
  zip.file(`${folder}/reports/${folder}.xbrl`, new TextEncoder().encode(input.xbrl), { date: ENTRY_DATE, createFolders: false })
  const bytes = await zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' })
  const base64 = Buffer.from(bytes).toString('base64')
  if (base64.length > INCOME_TAX_PACKAGE_MAX_CHARACTERS) {
    throw new IncomeTaxXbrlRefusedError([
      `Deklarationspaketet blir ${base64.length} tecken, och Skatteverket tar emot högst ${INCOME_TAX_PACKAGE_MAX_CHARACTERS} tecken (1 MB) i eget utrymme.`,
    ])
  }
  return { base64, byteLength: bytes.byteLength }
}
