import { sruAmount as formatAmount, sruDate as formatDate, sruTime as formatTime } from '@/lib/reports/sru/format'
import { buildInfoSru, sruBlankettType, sruFile, sruText } from '@/lib/reports/sru/envelope'
import { toRedovisare12 } from '@/lib/invariants/org-number'
import { truncateToWholeKronor } from '@/lib/money'
import { confirmedFigureFiled } from './confirmed-figures'
import { ink2NonNegativeCodes, resolveInk2FieldTable, type Ink2Blankett, type Ink2FieldTable } from './field-table'
import type {
  INK2Declaration,
  INK2RSRUCode,
  INK2SRutor,
  SRUSubmission,
} from './types'
import {
  INK2R_ASSET_CODES,
  INK2R_EQUITY_LIABILITY_CODES,
  INK2R_INCOME_CODES,
} from './types'

/**
 * SRU File Generator for INK2 (Aktiebolag)
 *
 * Generates a Skatteverket-compliant SRU submission consisting of:
 *   - INFO.SRU: submitter metadata
 *   - BLANKETTER.SRU: three blankett blocks (INK2, INK2R, INK2S)
 *
 * The envelope (line endings, sanitising, blankett type, INFO.SRU) is shared
 * with the NE-bilaga: lib/reports/sru/envelope.ts.
 * Encoding: ISO 8859-1 (handled by the API route when writing the response)
 * Amounts: integers in hela kronor, no decimals, no thousands separators
 * Org number: 12 digits with century prefix 16 for juridisk person
 * (toRedovisare12, the one conversion every filing shares)
 */

/**
 * Generate the BLANKETTER.SRU file content with three blankett blocks
 */
function generateBlanketterSru(declaration: INK2Declaration, now: Date, orgNumber12: string): string {
  const lines: string[] = []
  const { table } = resolveInk2FieldTable(declaration.fiscalYear.end)
  const uppgift = (blankett: Ink2Blankett, code: string, value: string) => {
    assertFieldInEdition(table, blankett, code)
    lines.push(`#UPPGIFT ${code} ${value}`)
  }

  const fiscalYearEnd = declaration.fiscalYear.end
  const companyName = sruText(declaration.companyInfo.companyName)
  const dateStr = formatDate(now)

  // Each blankett gets a unique timestamp (increment seconds)
  const time0 = formatTime(now)
  const time1 = formatTime(new Date(now.getTime() + 1000))
  const time2 = formatTime(new Date(now.getTime() + 2000))

  // ---- Block 1: INK2 (huvudblankett) ----
  lines.push(`#BLANKETT ${sruBlankettType('INK2', fiscalYearEnd)}`)
  lines.push(`#IDENTITET ${orgNumber12} ${dateStr} ${time0}`)
  lines.push(`#NAMN ${companyName}`)

  // Fiscal year dates
  uppgift('INK2', '7011', declaration.ink2['7011'])
  uppgift('INK2', '7012', declaration.ink2['7012'])

  // Överskott/underskott
  if (declaration.ink2['7104'] > 0) {
    uppgift('INK2', '7104', formatAmount(declaration.ink2['7104']))
  }
  if (declaration.ink2['7114'] > 0) {
    uppgift('INK2', '7114', formatAmount(declaration.ink2['7114']))
  }
  // Underlag för särskild löneskatt på pensionskostnader (1.4) and a
  // negative underlag (1.5).
  if (declaration.ink2['7132'] > 0) {
    uppgift('INK2', '7132', formatAmount(declaration.ink2['7132']))
  }
  if (declaration.ink2['7133'] > 0) {
    uppgift('INK2', '7133', formatAmount(declaration.ink2['7133']))
  }
  // Figures the user entered for the first page (1.16 gåva, 1581): only a
  // confirmed amount above 0 (confirmedFigureFiled), and only in an edition
  // that has the field.
  for (const figure of declaration.confirmedFigures) {
    if (figure.blankett === 'INK2' && confirmedFigureFiled(figure)) {
      uppgift('INK2', figure.code, formatAmount(figure.confirmed))
    }
  }

  lines.push('#BLANKETTSLUT')

  // ---- Block 2: INK2R (räkenskapsschema) ----
  lines.push(`#BLANKETT ${sruBlankettType('INK2R', fiscalYearEnd)}`)
  lines.push(`#IDENTITET ${orgNumber12} ${dateStr} ${time1}`)
  lines.push(`#NAMN ${companyName}`)

  // Fiscal year dates
  uppgift('INK2R', '7011', declaration.ink2['7011'])
  uppgift('INK2R', '7012', declaration.ink2['7012'])

  // All INK2R fields in canonical Skatteverket order: emit non-zero values only
  const ink2rCodes: INK2RSRUCode[] = [
    ...INK2R_ASSET_CODES,
    ...INK2R_EQUITY_LIABILITY_CODES,
    ...INK2R_INCOME_CODES,
  ]
  for (const code of ink2rCodes) {
    const value = declaration.ink2r[code]
    if (value !== 0) {
      uppgift('INK2R', code, formatAmount(value))
    }
  }

  lines.push('#BLANKETTSLUT')

  // ---- Block 3: INK2S (skattemässiga justeringar) ----
  lines.push(`#BLANKETT ${sruBlankettType('INK2S', fiscalYearEnd)}`)
  lines.push(`#IDENTITET ${orgNumber12} ${dateStr} ${time2}`)
  lines.push(`#NAMN ${companyName}`)

  // Fiscal year dates
  uppgift('INK2S', '7011', declaration.ink2s['7011'])
  uppgift('INK2S', '7012', declaration.ink2s['7012'])

  // INK2S numeric fields: emit non-zero values only
  const ink2sNumericFields: (keyof INK2SRutor)[] = [
    '7650',
    '7750',
    '7651',
    '7652',
    '7653',
    '7753',
    '7754',
    '7654',
    '7673',
    // 4.7 a, b, e, f and 4.8 a, c: share sales (./share-sales).
    '7755',
    '7656',
    '7658',
    '7757',
    '7758',
    '7660',
    '7666',
    '7765',
    '7763',
    '7671',
    '7672',
    '7670',
    '7770',
  ]
  for (const code of ink2sNumericFields) {
    const value = declaration.ink2s[code]
    if (typeof value === 'number' && value !== 0) {
      uppgift('INK2S', code, formatAmount(value))
    }
  }

  // Figures the user confirmed (confirmed-figures.ts): only a confirmed,
  // non-zero amount (confirmedFigureFiled), checked against the edition like
  // every other code.
  for (const figure of declaration.confirmedFigures) {
    if (figure.blankett === 'INK2S' && confirmedFigureFiled(figure)) {
      uppgift('INK2S', figure.code, formatAmount(figure.confirmed))
    }
  }

  // Upplysningar om årsredovisningen (Str_X): one box of each pair, none when not known.
  for (const code of upplysningarBoxes(declaration)) uppgift('INK2S', code, 'X')

  lines.push('#BLANKETTSLUT')

  // Required terminator
  lines.push('#FIL_SLUT')

  return sruFile(lines)
}

/**
 * Every code written must be a field of the blankett in the edition of its
 * period (INK2 gained 1581 and lost 1582 in 2026P4): writing another is a
 * bug, never a filing.
 */
function assertFieldInEdition(table: Ink2FieldTable, blankett: Ink2Blankett, code: string): void {
  if (!table.byBlankett[blankett].has(code)) {
    throw new Error(`SRU code ${code} is not a field of ${blankett} in the ${table.beskattningsperiod} edition`)
  }
}

/**
 * The declaration has sruBlockers: the books or the mapping must be corrected
 * before a file can exist, so every door answers it as a 422, not a
 * generation failure (the NE-bilaga's NESruBlockedError, the same rule).
 */
export class Ink2SruBlockedError extends Error {
  constructor(readonly blockers: string[]) {
    super(blockers.join(' '))
    this.name = 'Ink2SruBlockedError'
  }
}

/**
 * The Numeriskt_B fields the declaration would file below zero, as Swedish
 * sentences. The engine keeps every one of them at 0 or above (sign twins,
 * exclusive pairs, a blocker for 3.22); this is the last line, so a new
 * field or a new path can never put a refused block in the file.
 */
export function negativeNumerisktBFields(declaration: INK2Declaration): string[] {
  // Numeriskt_B is "Heltal: 0 - 999999999999" (Vardeforrad); a negative value
  // is a nivå 2-fel: "enstaka blankettblock tas inte emot" (Teknisk
  // information om filöverföring). Which codes are Numeriskt_B comes from the
  // edition of the blankett's period.
  const { table } = resolveInk2FieldTable(declaration.fiscalYear.end)
  const found: string[] = []
  const blocks = [
    ['INK2', declaration.ink2],
    ['INK2R', declaration.ink2r],
    ['INK2S', declaration.ink2s],
  ] as const
  for (const [form, fields] of blocks) {
    for (const [code, value] of Object.entries(fields)) {
      if (typeof value === 'number' && ink2NonNegativeCodes(table, form).has(code) && truncateToWholeKronor(value) < 0) {
        found.push(
          `Fält ${code} på ${form} är ${truncateToWholeKronor(value)} kr, men fältet kan inte vara negativt i SRU-filen. Skatteverket tar då inte emot blanketten, så filen skapas inte.`,
        )
      }
    }
  }
  return found
}

/**
 * Generate complete SRU submission (INFO.SRU + BLANKETTER.SRU)
 */
export function generateSRUSubmission(declaration: INK2Declaration): SRUSubmission {
  // A form that does not tie to the books would file figures that are not
  // the company's. Every SRU door builds here, so this refuses them all.
  if (declaration.sruBlockers.length > 0) {
    throw new Ink2SruBlockedError(declaration.sruBlockers)
  }
  const negative = negativeNumerisktBFields(declaration)
  if (negative.length > 0) {
    throw new Ink2SruBlockedError(negative)
  }
  const now = new Date()
  const info = declaration.companyInfo
  const identity12 = toRedovisare12(info.orgNumber ?? '', info.entityType)

  return {
    infoSru: buildInfoSru(
      {
        identity12,
        name: info.companyName,
        addressLine1: info.addressLine1,
        postalCode: info.postalCode,
        city: info.city,
        email: info.email,
      },
      now,
    ),
    blanketterSru: generateBlanketterSru(declaration, now, identity12),
    generatedAt: now.toISOString(),
  }
}

/**
 * Get ZIP filename for download
 */
export function getZipFilename(declaration: INK2Declaration): string {
  const year = declaration.fiscalYear.start.substring(0, 4)
  const orgNumber = declaration.companyInfo.orgNumber?.replace(/-/g, '') || 'unknown'
  return `INK2_SRU_${orgNumber}_${year}.zip`
}

/** The ticked boxes of the upplysningar om årsredovisningen: 8040 or 8041, 8044 or 8045. */
export function upplysningarBoxes(declaration: INK2Declaration): string[] {
  const { uppdragstagare, revision } = declaration.arsredovisningUpplysningar
  const boxes: string[] = []
  if (uppdragstagare !== null) boxes.push(uppdragstagare ? '8040' : '8041')
  if (revision !== null) boxes.push(revision ? '8044' : '8045')
  return boxes
}
