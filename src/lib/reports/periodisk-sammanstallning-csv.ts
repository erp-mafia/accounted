/**
 * The SKV574008 file for periodisk sammanställning, for upload in
 * Skatteverket's e-tjänst Filöverföring. The format is Skatteverket's
 * "Lämna periodisk sammanställning med filöverföring"
 * (https://www.skatteverket.se/foretag/moms/deklareramoms/periodisksammanstallningforvarorochtjanster/lamnaperiodisksammanstallningmedfiloverforing.4.7eada0316ed67d72822104.html):
 *
 *   SKV574008;
 *   {momsregistreringsnummer};{period};{kontaktperson};{telefon};{e-post}
 *   {köparens VAT-nummer};{varor};{trepartshandel};{tjänster};
 *   ...
 *
 *   - Line 2 opens with "Det 12-siffriga momsregistreringsnumret för den som
 *     är skyldig att lämna uppgifterna. Med eller utan landskoden SE.", written
 *     here without SE as Skatteverket's examples do ("556000016701"). The
 *     contact name is "högst 35 tecken"; the phone holds "endast siffror, med
 *     bindestreck efter riktnumret eller utlandsnummer, som inleds med
 *     plustecken [högst 17 tecken]"; the e-mail is a "Frivillig uppgift" and
 *     an empty field when there is none.
 *   - Each row is the buyer's VAT number with its country code, then "Värde av
 *     varuleveranser", "Värde av trepartshandel" and "Värde av tjänster enligt
 *     huvudregeln", in that order: whole kronor, a minus sign before a
 *     negative amount, 0 where the buyer's sales net to 0 kr ("Om det
 *     sammanlagda beloppet blir 0 kronor anger du 0"), an empty field where
 *     the column had none ("Om du inte har haft någon försäljning ska du
 *     markera med ett semikolon i kolumnen").
 *   - Period codes: YYMM monthly ("2505"), YY-Q quarterly ("25-2").
 *   - Avropslager codes X/Y/Z are not written: only amounts.
 *   - ISO-8859-1 (Latin-1), CRLF line endings.
 *   - The file name holds letters and digits only: "Filnamnet är valfritt,
 *     men kan bara innehålla bokstäverna A-Z, a-z och siffrorna 0-9", and
 *     the file "kan ha ändelsen .txt eller .csv".
 *
 * The e-tjänst refuses the whole file when line 2 breaks one of these limits
 * ("Fel som gör att en fil inte tas emot"), so the serializer refuses first
 * and names the field. It also refuses while the report has an error-level
 * warning. The caller (the file service) answers 400.
 */

import type { PeriodiskSammanstallningReport, PsRow, PsWarning } from './periodisk-sammanstallning'

export interface CsvFilerInfo {
  /** The company's momsregistreringsnummer: SE followed by 12 digits, or the 12 digits alone. */
  vatNumber: string
  contactName: string
  contactPhone: string
  /** Optional in the file. */
  contactEmail?: string | null
}

export class PsCsvBuildError extends Error {
  constructor(
    public readonly reason:
      | 'BLOCKING_WARNINGS'
      | 'MISSING_FILER_INFO'
      | 'INVALID_FILER_INFO'
      | 'INVALID_PERIOD_CODE',
    message: string,
    /** The findings that stop the file, on BLOCKING_WARNINGS. */
    public readonly findings: PsWarning[] = [],
  ) {
    super(message)
    this.name = 'PsCsvBuildError'
  }
}

const PERIOD_MONTHLY_RE = /^\d{2}(0[1-9]|1[0-2])$/
const PERIOD_QUARTERLY_RE = /^\d{2}-[1-4]$/

/** Skatteverket's limits on line 2 (SKV574008). */
const CONTACT_NAME_MAX = 35
const CONTACT_PHONE_MAX = 17
const FILER_VAT_NUMBER_RE = /^(?:SE)?(\d{12})$/
// Digits and hyphens, with a plus sign only in front of an international number.
const CONTACT_PHONE_RE = /^\+?(?=[-\d]*\d)[-\d]+$/

const SETTINGS_PLACE_SV = 'Inställningar → Bokföring och skatt → Moms och skatt'
const SETTINGS_PLACE_EN = 'Inställningar → Bokföring och skatt → Moms och skatt (Settings → Bookkeeping and tax → VAT and tax)'

/**
 * Encode the period for the file header.
 *   monthly:   YYMM     (e.g. 2505 for May 2025)
 *   quarterly: YY-Q     (e.g. 25-2 for Q2 2025)
 */
export function formatPeriodCode(
  type: 'monthly' | 'quarterly',
  year: number,
  period: number,
): string {
  const yy = String(year % 100).padStart(2, '0')
  if (type === 'monthly') {
    if (period < 1 || period > 12) {
      throw new PsCsvBuildError('INVALID_PERIOD_CODE', `Ogiltig månad: ${period}`)
    }
    return `${yy}${String(period).padStart(2, '0')}`
  }
  if (period < 1 || period > 4) {
    throw new PsCsvBuildError('INVALID_PERIOD_CODE', `Ogiltigt kvartal: ${period}`)
  }
  return `${yy}-${period}`
}

/**
 * The phone as the file writes it: the spaces a person types between digit
 * groups left out, nothing else changed ("08-123 45 67" is "08-1234567").
 */
export function psContactPhone(raw: string | null | undefined): string {
  return (raw ?? '').replace(/\s/g, '')
}

/** Why Skatteverket would refuse line 2, in Swedish and English. */
export interface PsFilerProblem {
  reason: 'MISSING_FILER_INFO' | 'INVALID_FILER_INFO'
  field: 'vat_number' | 'tax_contact_name' | 'tax_contact_phone'
  sv: string
  en: string
}

/**
 * The first thing on line 2 that makes the e-tjänst refuse the file, or null
 * when line 2 is fine. "Fel som gör att en fil inte tas emot": the
 * momsregistreringsnummer "är formellt felaktigt eller saknas", the contact's
 * name "saknas eller innehåller fler än 35 tecken", the phone "saknas, är
 * felaktigt (innehåller andra tecken än 0-9, - eller + eller innehåller fler
 * än 17 tecken)".
 */
export function psFilerProblem(filer: CsvFilerInfo): PsFilerProblem | null {
  if (!FILER_VAT_NUMBER_RE.test((filer.vatNumber ?? '').trim())) {
    return {
      reason: 'MISSING_FILER_INFO',
      field: 'vat_number',
      sv: `Företagets momsregistreringsnummer (SE följt av 12 siffror) saknas. Fyll i det under ${SETTINGS_PLACE_SV}.`,
      en: `The company's VAT registration number (SE followed by 12 digits) is missing. Add it under ${SETTINGS_PLACE_EN}.`,
    }
  }
  const name = (filer.contactName ?? '').trim()
  const phone = psContactPhone(filer.contactPhone)
  if (!name || !phone) {
    return {
      reason: 'MISSING_FILER_INFO',
      field: name ? 'tax_contact_phone' : 'tax_contact_name',
      sv: `Kontaktperson för skatteärenden saknas: Skatteverket kräver namn och telefon. Fyll i dem under ${SETTINGS_PLACE_SV} → Kontaktperson för skatteärenden.`,
      en: `The tax matters contact is missing: Skatteverket requires a name and a phone number. Add them under ${SETTINGS_PLACE_EN}.`,
    }
  }
  if (name.length > CONTACT_NAME_MAX) {
    return {
      reason: 'INVALID_FILER_INFO',
      field: 'tax_contact_name',
      sv: `Kontaktpersonens namn har ${name.length} tecken. Skatteverket tar emot högst ${CONTACT_NAME_MAX}. Korta det under ${SETTINGS_PLACE_SV} → Kontaktperson för skatteärenden.`,
      en: `The contact's name has ${name.length} characters. Skatteverket takes at most ${CONTACT_NAME_MAX}. Shorten it under ${SETTINGS_PLACE_EN}.`,
    }
  }
  if (!CONTACT_PHONE_RE.test(phone) || phone.length > CONTACT_PHONE_MAX) {
    return {
      reason: 'INVALID_FILER_INFO',
      field: 'tax_contact_phone',
      sv: `Telefonnumret ${phone} följer inte Skatteverkets format: endast siffror, med bindestreck efter riktnumret, eller ett utlandsnummer som inleds med plustecken, högst ${CONTACT_PHONE_MAX} tecken (till exempel 08-1234567). Ändra det under ${SETTINGS_PLACE_SV} → Kontaktperson för skatteärenden.`,
      en: `The phone number ${phone} does not follow Skatteverket's format: digits only, with a hyphen after the area code, or an international number starting with a plus sign, at most ${CONTACT_PHONE_MAX} characters (for example 08-1234567). Change it under ${SETTINGS_PLACE_EN}.`,
    }
  }
  return null
}

function csvField(value: string): string {
  // Skatteverket's CSV uses semicolon as separator. Any embedded semicolon or
  // newline would corrupt the line; strip them rather than quote (Skatteverket
  // does not document a quoting mechanism for SKV574008).
  return value.replace(/[;\r\n]/g, ' ').trim()
}

/**
 * The buyer's VAT number as a row of the file carries it: country code and
 * number. One line per such string, so the report keys its rows by it too.
 */
export function psFileVatNumber(row: Pick<PsRow, 'country' | 'vatNumber'>): string {
  return csvField(`${row.country}${row.vatNumber}`)
}

/** An amount field: the whole kronor, 0 when the column's sales net to 0 kr, empty when it had none. */
function amountField(row: PsRow, column: 'goods' | 'triangulation' | 'services'): string {
  const amount = row[column]
  if (Number.isFinite(amount) && amount !== 0) return String(Math.trunc(amount))
  return row.booked[column] ? '0' : ''
}

/** Whether the file writes this column for the row: an amount, or the 0 of sales that net to 0 kr. */
export function psColumnInFile(row: PsRow, column: 'goods' | 'triangulation' | 'services'): boolean {
  return amountField(row, column) !== ''
}

export function buildPeriodiskSammanstallningCsv(
  report: PeriodiskSammanstallningReport,
  filer: CsvFilerInfo,
): { filename: string; content: Buffer; mimeType: string } {
  // 1. Line 2 as the e-tjänst takes it?
  const problem = psFilerProblem(filer)
  if (problem) throw new PsCsvBuildError(problem.reason, problem.sv)
  const vatDigits = FILER_VAT_NUMBER_RE.exec(filer.vatNumber.trim())![1]

  // 2. No blocking warnings?
  const blockingErrors = report.warnings.filter(w => w.level === 'error')
  if (blockingErrors.length > 0) {
    throw new PsCsvBuildError(
      'BLOCKING_WARNINGS',
      `${blockingErrors.length} blockerande fel måste åtgärdas innan CSV kan laddas ner.`,
      blockingErrors,
    )
  }

  // 3. Period code.
  const periodCode = formatPeriodCode(report.period.type, report.period.year, report.period.period)
  // Defensive: formatPeriodCode already validates, but double-check via regex.
  const re = report.period.type === 'monthly' ? PERIOD_MONTHLY_RE : PERIOD_QUARTERLY_RE
  if (!re.test(periodCode)) {
    throw new PsCsvBuildError('INVALID_PERIOD_CODE', `Periodkod ${periodCode} matchar inte SKV-format.`)
  }

  // 4. Assemble lines.
  const lines: string[] = []
  lines.push('SKV574008;')
  lines.push(
    [
      vatDigits,
      periodCode,
      csvField(filer.contactName),
      psContactPhone(filer.contactPhone),
      csvField(filer.contactEmail ?? ''),
    ].join(';'),
  )

  for (const row of report.rows) {
    const amounts = [amountField(row, 'goods'), amountField(row, 'triangulation'), amountField(row, 'services')]
    // A row with no sale in any column has nothing to report (defensive: the
    // generator lists no such row, but a row could be passed in manually).
    if (amounts.every((field) => field === '')) continue

    lines.push([psFileVatNumber(row), ...amounts, ''].join(';'))
  }

  // CRLF line endings, ISO-8859-1 encoded.
  const text = lines.join('\r\n') + '\r\n'
  const content = Buffer.from(text, 'latin1')

  const periodLabel = report.period.type === 'monthly'
    ? periodCode                       // 2505
    : periodCode.replace('-', 'Q')     // 25Q2: the file name takes no hyphen

  return {
    // Letters and digits only (see the header): the period, then the
    // momsregistreringsnummer as SE and its 12 digits.
    filename: `PeriodiskSammanstallning${periodLabel}SE${vatDigits}.csv`,
    content,
    mimeType: 'text/csv; charset=iso-8859-1',
  }
}
