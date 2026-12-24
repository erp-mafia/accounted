/**
 * The K2 note on the uppskrivningsfond (ÅRL 5 kap. 11 §, which 5 kap. 1 §
 * puts on mindre företag too, and which BFNAR 2016:10 punkt 4.12 names at
 * the post in the balance sheet). The books show how the fund changed, not
 * how a set-aside was taxed, what a transfer was used for or what the assets
 * would have stood at without the uppskrivning: the person writes it, the
 * year cannot be locked without it, and the text prints in the PDF and is
 * tagged in the iXBRL document. When the note is asked for:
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
const SIZE = 'Fonden var 100 000 kr vid årets början och 60 000 kr vid årets slut.'
const USE = '40 000 kr har förts till balanserat resultat. Marken skulle utan uppskrivning ha tagits upp till 250 000 kr.'

/** Land written up in 2024; in 2025 a part of the fund is moved to fritt eget kapital, unless nothing moves. */
async function build({ moved = true, answer }: { moved?: boolean; answer?: Record<string, unknown> } = {}) {
  const tables = reportBooks('aktiebolag')
  bookInReportBooks(tables, { date: '2024-06-30', description: 'Uppskrivning av mark', lines: [['1130', 100_000, 0], ['2085', 0, 100_000]] })
  if (moved) {
    bookInReportBooks(tables, { date: '2025-06-30', description: 'Från uppskrivningsfonden', lines: [['2085', 40_000, 0], ['2091', 0, 40_000]] })
  }
  tables.arsredovisning_narratives[0].disclosure_answers = {
    'not.rattelse': { applies: false },
    ...(answer ? { 'not.uppskrivningsfond': answer } : {}),
  }
  const db = createLedgerFakeDb({ companyId: BOOKS_COMPANY_ID, tables })
  return buildCanonicalAnnualReport(db.supabase as never, BOOKS_COMPANY_ID, 'fp-2025', OPTIONS)
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-02-01T10:00:00Z'))
})
afterEach(() => {
  vi.useRealTimers()
})

describe('K2 note on the uppskrivningsfond (ÅRL 5 kap. 11 §)', () => {
  it('asks for the text when the fund has changed, with the balance sheet figures beside the question', async () => {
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
    // The amounts are printed with no-break spaces.
    expect(asked.hint?.replace(/\s/g, ' ')).toBe(
      'Enligt balansräkningen var fonden 100 000 kr vid årets början och 60 000 kr vid årets slut.',
    )
  })

  it('prints the text as a note, tags it, and asks for nothing more', async () => {
    const model = await build({ answer: { text: `${SIZE}\n\n${USE}` } })
    const note = model.report.noter.find((entry) => entry.title === TITLE)
    expect(note?.body).toBe(`${SIZE}\n\n${USE}`)
    expect(model.report.noter.map((entry) => entry.number)).toEqual(model.report.noter.map((_, index) => index + 1))
    expect(model.validation.issues.map((issue) => issue.code)).not.toContain(CODE)

    const pdf = pdfTextStrings(await renderToBuffer(ArsredovisningPDF({ data: model.report }))).join(' ')
    expect(pdf.replace(/\s+/g, ' ')).toContain('har förts till balanserat resultat')

    if (!model.ixbrl) throw new Error('the model carries no iXBRL input')
    const { xhtml } = generateIxbrlDocument(model.ixbrl)
    expect(xhtml).toContain(`Not ${note?.number} ${TITLE}`)
    expect(xhtml).toMatch(new RegExp(`contextRef="period0" name="${CONCEPT}"[^>]*><p>${SIZE}</p>\\s*<p>${USE}</p></ix:nonNumeric>`))
    expect(XMLValidator.validate(xhtml)).toBe(true)
  }, 30_000)

  it('gives the page the answer it asks for and no other, as content of Noter', async () => {
    const { report } = await build({ answer: { text: SIZE } })
    expect(report.disclosures.disclosure_answers).toEqual({ 'not.uppskrivningsfond': { text: SIZE } })
    const input = { report, profile: null, tax: null }
    expect(flowStepContent('notes', input)).toMatchObject({ disclosures: report.disclosures })
    expect(flowStepContent('directors_report', input)).toMatchObject({ k3_answers: undefined })
  })

  it('leaves a year whose fund did not change as it was: nothing asked, stored or printed', async () => {
    const { report, validation } = await build({ moved: false, answer: { text: SIZE } })
    expect(report.noter.map((note) => note.title)).not.toContain(TITLE)
    expect(validation.issues.map((issue) => issue.code)).not.toContain(CODE)
    expect(report).not.toHaveProperty('k2_disclosures')
    expect(report.disclosures).not.toHaveProperty('disclosure_answers')
  })
})
