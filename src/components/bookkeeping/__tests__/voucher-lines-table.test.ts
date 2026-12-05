import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { lineTextAddsSomething, voucherLinesTotals } from '../VoucherLinesTable'

describe('voucherLinesTotals', () => {
  it('sums every line that is not struck, to the öre, whatever the amount type', () => {
    // The verifikat list summed the raw lines and the approval card took the
    // staged totals; one rule now: the lines shown, minus rättelse-struck ones.
    expect(
      voucherLinesTotals([
        { account_number: '5410', debit_amount: '100.10', credit_amount: 0 },
        { account_number: '2641', debit_amount: 25.025, credit_amount: null },
        { account_number: '1930', debit_amount: 0, credit_amount: 125.13 },
        { account_number: '5410', debit_amount: 999, credit_amount: 0, struck: true },
      ]),
    ).toEqual({ debit: 125.13, credit: 125.13 })
  })
})

describe('lineTextAddsSomething', () => {
  it('hides a text that only repeats the account name or the verifikat text', () => {
    expect(lineTextAddsSomething('Företagskonto', 'Företagskonto')).toBe(false)
    expect(lineTextAddsSomething(' telia mars ', 'Telefon', ['Telia mars'])).toBe(false)
    expect(lineTextAddsSomething('', 'Telefon')).toBe(false)
  })

  it('shows a text that adds something', () => {
    expect(lineTextAddsSomething('Telia mars', 'Telefon', ['Mars'])).toBe(true)
    expect(lineTextAddsSomething('Telia mars', null)).toBe(true)
  })
})

/*
 * The read-only konteringar of the review steps and previews render through
 * the one table: a hand-built Konto/Debet/Kredit table, or a second phone copy
 * of one, in these files is the drift coming back.
 */
describe('surfaces on the shared voucher lines table', () => {
  const root = path.resolve(__dirname, '../../../')
  it.each([
    'components/bookkeeping/JournalEntryReviewContent.tsx',
    'components/suppliers/SupplierInvoiceReviewContent.tsx',
    'components/transactions/QuickReviewDialog.tsx',
    'components/bookkeeping/year-end/PreviewStep.tsx',
    'components/bookkeeping/JournalEntryDetail.tsx',
  ])('%s', (rel) => {
    const src = fs.readFileSync(path.join(root, rel), 'utf8')
    expect(src).toContain('<VoucherLinesTable')
    expect(src).not.toMatch(/sm:hidden space-y-1\.5/)
    expect(src).not.toMatch(/divide-y divide-border text-sm sm:hidden/)
  })

  it('the verifikat page keeps Swedish heads in both locales', () => {
    const src = fs.readFileSync(path.join(root, 'components/bookkeeping/JournalEntryDetail.tsx'), 'utf8')
    expect(src).toMatch(/<VoucherLinesTable[\s\S]*?\bswedish\b/)
  })

  it('the year-end preview keeps Swedish heads in both locales', () => {
    const src = fs.readFileSync(path.join(root, 'components/bookkeeping/year-end/PreviewStep.tsx'), 'utf8')
    expect(src).toMatch(/<VoucherLinesTable[\s\S]*?\bswedish\b/)
  })
})

/*
 * crm#1232: a 59-character BAS name ("Valutakursvinster på fordringar och
 * skulder av rörelsekarak...") on one unbreakable line made the table about
 * 700px wide in the 640px review panel on /pending, so Debet and Kredit sat
 * behind a hidden sideways scroll. The Konto cell wraps; the amounts stay on
 * one line (a split amount reads as two numbers).
 */
describe('long account names wrap instead of pushing the amounts out', () => {
  const src = fs.readFileSync(path.resolve(__dirname, '../VoucherLinesTable.tsx'), 'utf8')
  const bodyCells = [...src.matchAll(/<td(?: translate="no")? className=\{cn\(VTD_CLASS,([^}]*)\)\}>/g)].map((m) => m[1])

  it('the Konto column has neither a fixed width nor nowrap', () => {
    expect(src).not.toMatch(/w-\[180px\]/)
    expect(bodyCells[0]).toBeDefined()
    expect(bodyCells[0]).not.toContain('whitespace-nowrap')
  })

  it('the Debet and Kredit cells stay on one line', () => {
    const amountCells = bodyCells.filter((cls) => cls.includes('tabular-nums'))
    expect(amountCells).toHaveLength(2)
    for (const cls of amountCells) expect(cls).toContain('whitespace-nowrap')
  })
})

/*
 * A page the browser translates swaps the text nodes it translates for its
 * own, while React keeps writing updates into the ones it rendered: a figure
 * that changed in place kept its old value on screen. The figures stay out of
 * translation.
 */
describe('the figures stay out of page translation', () => {
  const src = fs.readFileSync(path.resolve(__dirname, '../VoucherLinesTable.tsx'), 'utf8')

  it('marks the Debet, Kredit and Summa cells translate="no"', () => {
    const figureCells = [...src.matchAll(/<td([^>]*?)className=\{cn\((?:VTD_CLASS|TOTAL_TD_CLASS), '[^']*text-right[^']*'\)\}>/g)]
    expect(figureCells).toHaveLength(4)
    for (const [, attributes] of figureCells) expect(attributes).toContain('translate="no"')
  })
})

/*
 * A Beskrivning head stood over an empty column whenever no line had a text
 * of its own (most verifikat): the column shows only when a line has one.
 */
describe('the text column shows only when a line has a text', () => {
  const src = fs.readFileSync(path.resolve(__dirname, '../VoucherLinesTable.tsx'), 'utf8')

  it('gates the head, the cells and the spans on one flag', () => {
    expect(src).toContain("const showTextColumn = rows.some(({ line, showText }) => showText || Boolean(line.extra))")
    expect(src).toContain("{showTextColumn && <th className={VTH_CLASS}>{head('description')}</th>}")
    expect(src).toContain('colSpan={showTextColumn ? 4 : 3}')
    expect(src).toContain('colSpan={showTextColumn ? 2 : 1}')
  })
})
