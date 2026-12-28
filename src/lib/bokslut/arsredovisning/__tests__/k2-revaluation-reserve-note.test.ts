/**
 * The K2 note on the uppskrivningsfond (ÅRL 5 kap. 11 §, which 5 kap. 1 §
 * puts on mindre företag too, and which BFNAR 2016:10 punkt 4.12 names at
 * the post in the balance sheet). The books show how the fund changed, and
 * the note prints it. How a set-aside was taxed, what a transfer was used for
 * and what the assets would have stood at without the uppskrivning the person
 * writes: the year cannot be locked without it. The note prints in the PDF
 * and is tagged in the iXBRL document. When the note is asked for:
 * uppskrivningsfond-note.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { XMLValidator } from 'fast-xml-parser'
import { renderToBuffer } from '@react-pdf/renderer'
import { pdfTextStrings } from '@/tests/pdf-text'
import { createLedgerFakeDb } from '@/tests/ledger-fake-db'
import { BOOKS_COMPANY_ID, bookInReportBooks, reportBooks } from '@/tests/fixtures/report-books'
import { generateIxbrlDocument } from '@/lib/bokslut/ixbrl/document/generate'
import { ArsredovisningPDF } from '../arsredovisning-pdf'
import { flowStepContent } from '../flow/state'
import { buildCanonicalAnnualReport } from '../model'

const OPTIONS = { generatedAt: '2026-02-01T10:00:00.000Z', todayIso: '2026-02-01' }
const CODE = 'AR-NOTE-REVALUATION-RESERVE'
const TITLE = 'Uppskrivningsfond'
const CONCEPT = 'se-gen-base:NotUppskrivningsfond'
/** What the note says of the fund by itself, from the books. */
const AMOUNTS = ['Belopp vid årets ingång 100 000 kr', 'Omföring mellan poster i eget kapital −40 000 kr', 'Belopp vid årets utgång 60 000 kr']
const USE = 'Det som har förts från fonden har ökat balanserat resultat.'
const VALUE = 'Marken skulle utan uppskrivning ha tagits upp till 250 000 kr.'

/** Amounts are printed with no-break spaces. */
const plain = (text: string | null | undefined) => text?.replace(/[^\S\n]/g, ' ')

type Voucher = Parameters<typeof bookInReportBooks>[1]
const WRITTEN_UP: Voucher = { date: '2024-06-30', description: 'Uppskrivning av mark', lines: [['1130', 100_000, 0], ['2085', 0, 100_000]] }
const MOVED: Voucher = { date: '2025-06-30', description: 'Från uppskrivningsfonden', lines: [['2085', 40_000, 0], ['2091', 0, 40_000]] }

interface Year {
  /** Land written up in 2024 and a part of the fund moved in 2025, when nothing else is said. */
  vouchers?: Voucher[]
  answer?: Record<string, unknown>
  /** What else the person has saved, by the ids of the vouchers. */
  saved?: (ids: string[]) => Record<string, unknown>
}

async function build({ vouchers = [WRITTEN_UP, MOVED], answer, saved }: Year = {}) {
  const tables = reportBooks('aktiebolag')
  const ids = vouchers.map((voucher) => bookInReportBooks(tables, voucher))
  Object.assign(tables.arsredovisning_narratives[0], {
    disclosure_answers: { 'not.rattelse': { applies: false }, ...(answer ? { 'not.uppskrivningsfond': answer } : {}) },
    ...saved?.(ids),
  })
  const db = createLedgerFakeDb({ companyId: BOOKS_COMPANY_ID, tables })
  return buildCanonicalAnnualReport(db.supabase as never, BOOKS_COMPANY_ID, 'fp-2025', OPTIONS)
}

/** The lines the note prints by itself, above the person's text. */
async function printed(year: Year): Promise<string[]> {
  const { report } = await build({ ...year, answer: { text: USE } })
  const [amounts, text] = plain(report.noter.find((entry) => entry.title === TITLE)?.body)?.split('\n\n') ?? []
  expect(text).toBe(USE)
  return amounts.split('\n')
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-02-01T10:00:00Z'))
})
afterEach(() => {
  vi.useRealTimers()
})

describe('K2 note on the uppskrivningsfond (ÅRL 5 kap. 11 §)', () => {
  it('asks for the text when the fund has changed, with what the books say of its year beside the question', async () => {
    const model = await build()
    expect(model.report.accounting_framework).toBe('k2')
    expect(model.report.noter.map((note) => note.title)).not.toContain(TITLE)
    expect(model.validation.issues.filter((issue) => issue.code === CODE)).toEqual([
      expect.objectContaining({
        severity: 'error',
        section: 'notes',
        remediation: 'Skriv texten under Noter att skriva och klicka på Spara noterna.',
      }),
    ])
    const [asked, ...others] = model.report.k2_disclosures ?? []
    expect(others).toEqual([])
    expect(asked).toMatchObject({ id: 'not.uppskrivningsfond', status: 'missing' })
    expect(plain(asked.hint)).toBe(`Noten skriver själv ut fondens belopp: ${AMOUNTS.join('; ')}.`)
  })

  it("prints the fund's amounts and the text as a note, tags it, and asks for nothing more", async () => {
    const model = await build({ answer: { text: `${USE}\n\n${VALUE}` } })
    const note = model.report.noter.find((entry) => entry.title === TITLE)
    expect(plain(note?.body)).toBe(`${AMOUNTS.join('\n')}\n\n${USE}\n\n${VALUE}`)
    expect(model.report.noter.map((entry) => entry.number)).toEqual(model.report.noter.map((_, index) => index + 1))
    expect(model.validation.issues.map((issue) => issue.code)).not.toContain(CODE)

    const pdf = pdfTextStrings(await renderToBuffer(ArsredovisningPDF({ data: model.report }))).join(' ')
    // The PDF's font has no minus sign: it prints a hyphen (pdf-format.ts).
    for (const line of [...AMOUNTS, 'har ökat balanserat resultat']) expect(pdf.replace(/\s+/g, ' ')).toContain(line.replace('−', '-'))

    if (!model.ixbrl) throw new Error('the model carries no iXBRL input')
    const { xhtml } = generateIxbrlDocument(model.ixbrl)
    expect(xhtml).toContain(`Not ${note?.number} ${TITLE}`)
    expect(plain(xhtml)).toMatch(
      new RegExp(`contextRef="period0" name="${CONCEPT}"[^>]*><p>${AMOUNTS.join('<br/>')}</p>\\s*<p>${USE}</p>\\s*<p>${VALUE}</p></ix:nonNumeric>`),
    )
    expect(XMLValidator.validate(xhtml)).toBe(true)
  }, 30_000)

  const SET_ASIDE: Voucher = { date: '2025-03-31', description: 'Uppskrivning av byggnad', lines: [['1110', 50_000, 0], ['2085', 0, 50_000]] }
  const TAKEN_BACK: Voucher = { date: '2025-09-30', description: 'Nedsättning av mark', lines: [['2085', 20_000, 0], ['1130', 0, 20_000]] }

  it.each<[string, Voucher[]]>([
    ['two verifikat', [SET_ASIDE, TAKEN_BACK]],
    ['one verifikat', [{ ...SET_ASIDE, lines: [...SET_ASIDE.lines, ...TAKEN_BACK.lines] }]],
  ])('prints what was set aside and what was taken back, not their net: %s', async (_, vouchers) => {
    expect(await printed({ vouchers: [WRITTEN_UP, ...vouchers] })).toEqual([
      'Belopp vid årets ingång 100 000 kr',
      'Uppskrivning av anläggningstillgång 50 000 kr',
      'Uppskrivning av anläggningstillgång −20 000 kr',
      'Belopp vid årets utgång 130 000 kr',
    ])
  })

  it('prints a set-aside on the row the person chose, also when the opening they stated evens the row out', async () => {
    const booked: Voucher = { ...WRITTEN_UP, date: '2025-06-30' }
    const saved = ([id]: string[]) => ({
      equity_movement_overrides: { [id]: 'rattelse_av_fel' },
      comparison_figures: { Uppskrivningsfond: 100_000 },
    })
    expect(await printed({ vouchers: [booked], saved })).toEqual([
      'Belopp vid årets ingång 100 000 kr',
      'Effekt av rättelse av fel 100 000 kr',
      'Effekt av rättelse av fel −100 000 kr',
      'Belopp vid årets utgång 100 000 kr',
    ])
  })

  it('takes the krona the two balance sheets round by into the amount booked', async () => {
    const vouchers: Voucher[] = [
      { ...WRITTEN_UP, lines: [['1130', 100_000.4, 0], ['2085', 0, 100_000.4]] },
      { ...MOVED, lines: [['2085', 40_000.7, 0], ['2091', 0, 40_000.7]] },
    ]
    const lines = await printed({ vouchers })
    expect(lines).toHaveLength(3)
    const [opening, taken, closing] = lines.map((line) => Number(line.replace(/[^0-9−]/g, '').replace('−', '-')))
    expect(opening + taken).toBe(closing)
  })

  it('gives the page the answer it asks for and no other, as content of Noter', async () => {
    const { report } = await build({ answer: { text: USE } })
    expect(report.disclosures.disclosure_answers).toEqual({ 'not.uppskrivningsfond': { text: USE } })
    const input = { report, profile: null, tax: null }
    expect(flowStepContent('notes', input)).toMatchObject({ disclosures: report.disclosures })
    expect(flowStepContent('directors_report', input)).toMatchObject({ k3_answers: undefined })
  })

  it('leaves a year whose fund did not change as it was: nothing asked, stored or printed', async () => {
    const { report, validation } = await build({ vouchers: [WRITTEN_UP], answer: { text: USE } })
    expect(report.noter.map((note) => note.title)).not.toContain(TITLE)
    expect(validation.issues.map((issue) => issue.code)).not.toContain(CODE)
    expect(report).not.toHaveProperty('k2_disclosures')
    expect(report.disclosures).not.toHaveProperty('disclosure_answers')
    // The land was written up in the comparison year: its report is stored without a word of it too.
    for (const stored of [report.equity_specification?.current, report.equity_specification?.previous]) {
      expect(stored).toBeTruthy()
      expect(stored).not.toHaveProperty('revaluation_set_aside')
      expect(stored).not.toHaveProperty('revaluation_reserve_moves')
    }
  })
})
