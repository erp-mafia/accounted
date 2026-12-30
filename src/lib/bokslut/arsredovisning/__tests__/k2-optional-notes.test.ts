/**
 * What a K2 årsredovisning prints of the notes a company can have nothing to
 * state in, and of note 1 in the company's own words.
 *
 * BFN:s vägledning K2, the comment to punkt 18.1: a company with nothing to
 * state in a note need not give the note, and nothing stops it from stating
 * more than it has to. Punkt 18.3 a: note 1 says that årsredovisningslagen
 * and BFNAR 2016:10 are followed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { XMLValidator } from 'fast-xml-parser'
import { renderToBuffer } from '@react-pdf/renderer'
import { pdfTextStrings } from '@/tests/pdf-text'
import { createLedgerFakeDb } from '@/tests/ledger-fake-db'
import { BOOKS_COMPANY_ID, reportBooks } from '@/tests/fixtures/report-books'
import { generateIxbrlDocument } from '@/lib/bokslut/ixbrl/document/generate'
import { ArsredovisningPDF } from '../arsredovisning-pdf'
import { buildCanonicalAnnualReport } from '../model'

const OPTIONS = { generatedAt: '2026-02-01T10:00:00.000Z', todayIso: '2026-02-01' }
const SECURITIES = 'Ställda säkerheter'
const CONTINGENT = 'Eventualförpliktelser'
const PRINCIPLES = 'Redovisnings- och värderingsprinciper'
const OWN = 'Vi följer årsredovisningslagen och BFNAR 2016:10 (K2).'
const OWN_MORE = 'Uppdrag till fast pris redovisas enligt huvudregeln.'

async function build(narrative: Record<string, unknown> = {}) {
  const tables = reportBooks('aktiebolag')
  Object.assign(tables.arsredovisning_narratives[0], narrative)
  const db = createLedgerFakeDb({ companyId: BOOKS_COMPANY_ID, tables })
  const model = await buildCanonicalAnnualReport(db.supabase as never, BOOKS_COMPANY_ID, 'fp-2025', OPTIONS)
  expect(model.report.accounting_framework).toBe('k2')
  if (!model.ixbrl) throw new Error('the model carries no iXBRL input')
  const { xhtml } = generateIxbrlDocument(model.ixbrl)
  expect(XMLValidator.validate(xhtml)).toBe(true)
  return { model, xhtml, titles: model.report.noter.map((note) => note.title), codes: model.validation.issues.map((i) => i.code) }
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-02-01T10:00:00Z'))
})
afterEach(() => {
  vi.useRealTimers()
})

describe('K2 notes on ställda säkerheter and eventualförpliktelser', () => {
  it('prints neither when there is nothing to state, in the report, the PDF and the iXBRL document', async () => {
    const { model, xhtml, titles, codes } = await build({
      securities_pledged_confirmed: true,
      contingent_liabilities_confirmed: true,
    })
    expect(titles).not.toContain(SECURITIES)
    expect(titles).not.toContain(CONTINGENT)
    expect(model.report.noter.map((n) => n.number)).toEqual(model.report.noter.map((_, index) => index + 1))
    expect(xhtml).not.toContain('NotStalldaSakerheter')
    expect(xhtml).not.toContain('NotEventualforpliktelser')
    const pdf = pdfTextStrings(await renderToBuffer(ArsredovisningPDF({ data: model.report }))).join(' ')
    expect(pdf).not.toContain(SECURITIES)
    expect(pdf).not.toContain(CONTINGENT)
    expect(codes).not.toContain('AR-NOTE-SECURITIES-UNCONFIRMED')
    expect(codes).not.toContain('AR-NOTE-CONTINGENT-UNCONFIRMED')
  }, 30_000)

  it('still asks for the answer: a note left out is a stated Nej, never an open question', async () => {
    const { codes } = await build()
    expect(codes).toContain('AR-NOTE-SECURITIES-UNCONFIRMED')
    expect(codes).toContain('AR-NOTE-CONTINGENT-UNCONFIRMED')
  })

  it('prints and tags the one that has something to state', async () => {
    const { xhtml, titles } = await build({ securities_pledged: 'Företagsinteckningar 200 000 kr' })
    expect(titles).toContain(SECURITIES)
    expect(titles).not.toContain(CONTINGENT)
    expect(xhtml).toMatch(/name="se-gen-base:NotStalldaSakerheter"[^>]*>Företagsinteckningar 200 000 kr</)
  })

  it('prints a text the company wrote itself, also one that says there are none', async () => {
    const { model } = await build({ contingent_liabilities: 'Inga.' })
    expect(model.report.noter.find((n) => n.title === CONTINGENT)?.body).toBe('Inga.')
  })
})

describe('K2 note 1 in the company\'s own words', () => {
  it('prints the own text in the report and as the tagged fact of the iXBRL document', async () => {
    const { model, xhtml, codes } = await build({ note_overrides: { redovisningsprinciper_k2: `${OWN}\n\n${OWN_MORE}` } })
    const note = model.report.noter.find((n) => n.title === PRINCIPLES)
    expect(note).toMatchObject({ number: 1, key: 'redovisningsprinciper_k2', body: `${OWN}\n\n${OWN_MORE}` })
    expect(note?.generated_body).toContain('BFNAR 2016:10')
    expect(xhtml).toMatch(/name="se-gen-base:RedovisningsVarderingsprinciper"[^>]*><p>Vi följer/)
    expect(xhtml).toContain(OWN_MORE)
    expect(codes).not.toContain('AR-NOTE-PRINCIPLES-FRAMEWORK')
  })

  it('blocks an own text that no longer says which rules the årsredovisning follows', async () => {
    const { model } = await build({ note_overrides: { redovisningsprinciper_k2: OWN_MORE } })
    expect(model.validation.issues.filter((i) => i.code === 'AR-NOTE-PRINCIPLES-FRAMEWORK')).toMatchObject([
      { severity: 'error', section: 'notes' },
    ])
  })

  it('leaves a text stored for a K3 year out', async () => {
    const { model } = await build({ note_overrides: { redovisningsprinciper: 'Enligt BFNAR 2012:1 (K3).' } })
    expect(model.report.noter[0]).toMatchObject({ title: PRINCIPLES, key: 'redovisningsprinciper_k2' })
    expect(model.report.noter[0].body).toContain('BFNAR 2016:10')
    expect(model.report.noter[0]).not.toHaveProperty('generated_body')
  })
})
