import { describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { InvoiceExtractionResult } from '@/types'
import { roundOre } from '@/lib/money'
import type { SupplierInvoiceLineItem } from '@/lib/supplier-invoices/form-payload'
import { accountOfReading, rowsStandAsPut } from '@/lib/supplier-invoices/reading-rows'
import { reverseChargeRateOf } from '@/lib/supplier-invoices/reverse-charge-rate'
import { totalFirstFill, rowNetFromInvoiceTotals } from '@/lib/supplier-invoices/total-first'
import { accountAfterInvoiceWords, ownRowAccrual, readingFormRows, readingRowsForNewTreatment, readingRowsStand, supplierOfReading, useInboxPrefill, type InboxItemData } from '../use-inbox-prefill'

vi.mock('next-intl', () => ({ useTranslations: () => (key: string) => key, useLocale: () => 'sv' }))

type Apply = (item: InboxItemData) => boolean

/** The hook's applyInboxItem, handed out of one server render. */
function captureApply(
  onInvoiceTotal: (total: number) => void,
  more: Partial<Parameters<typeof useInboxPrefill>[0]> = {},
): Apply {
  const applies: Apply[] = []
  function Harness({ sink }: { sink: Apply[] }) {
    const { applyInboxItem } = useInboxPrefill({
      inboxItemId: null,
      suppliersLoaded: true,
      suppliers: [],
      setValue: vi.fn(),
      replace: vi.fn(),
      reset: vi.fn(),
      getValues: vi.fn(() => ({})) as never,
      t: ((key: string) => key) as never,
      onInvoiceTotal,
      ...more,
    })
    sink.push(applyInboxItem)
    return null
  }
  renderToStaticMarkup(createElement(Harness, { sink: applies }))
  if (!applies[0]) throw new Error('not rendered')
  return applies[0]
}

const item = (extracted: Partial<InvoiceExtractionResult>): InboxItemData => ({
  id: 'inbox-1',
  matched_supplier_id: null,
  document_id: 'doc-1',
  extracted_data: extracted as InvoiceExtractionResult,
})

describe('useInboxPrefill', () => {
  it('hands the billed total to Fakturabelopp, so an inbox arrival gets its öresavrundning (crm#1595)', () => {
    const onInvoiceTotal = vi.fn()
    const apply = captureApply(onInvoiceTotal)
    // The reading of the invoice in the report: 4 990 + 299,40 moms, billed 5 289 after rounding -0,40.
    apply(item({
      totals: { total: 5289, subtotal: 4990, vatAmount: 299.4, roundingAmount: -0.4 },
      lineItems: [{ description: 'E-bok', quantity: 1, unitPrice: 4990, lineTotal: 4990, vatRate: 6 }],
    } as unknown as Partial<InvoiceExtractionResult>))
    expect(onInvoiceTotal).toHaveBeenCalledWith(5289)
  })

  it('hands nothing on when the reading has no total', () => {
    const onInvoiceTotal = vi.fn()
    const apply = captureApply(onInvoiceTotal)
    apply(item({ totals: { total: null, subtotal: null, vatAmount: null } } as unknown as Partial<InvoiceExtractionResult>))
    expect(onInvoiceTotal).not.toHaveBeenCalled()
  })

  const invoice = { invoiceNumber: '1001', invoiceDate: '2026-10-31', dueDate: null, paymentReference: null, currency: 'SEK' }
  // The read lines of the reported invoice: 769,00 net, 961,25 with their moms.
  const readLines = [
    { description: 'Abonnemang', quantity: 1, unitPrice: 299, lineTotal: 299, vatRate: 25, accountSuggestion: null },
    { description: 'Surf', quantity: 1, unitPrice: 250, lineTotal: 250, vatRate: 25, accountSuggestion: null },
    { description: 'Samtal', quantity: 1, unitPrice: 220, lineTotal: 220, vatRate: 25, accountSuggestion: null },
  ]

  // The reported reading: a telecom invoice billing 1 136,00 with 227,20 moms,
  // whose read lines stop 174,75 kr short of it (769,00 + 192,25 = 961,25).
  // It opened as three rows, an empty Moms and "Diff +174,75 kr mot raderna".
  it('opens a reading whose lines fall short with the invoice totals on one row', () => {
    const onInvoiceTotal = vi.fn()
    const onInvoiceVat = vi.fn()
    const replace = vi.fn()
    const apply = captureApply(onInvoiceTotal, { onInvoiceVat, replace })
    apply(item({ invoice, totals: { total: 1136, subtotal: null, vatAmount: 227.2 }, lineItems: readLines }))

    expect(onInvoiceTotal).toHaveBeenCalledWith(1136)
    expect(onInvoiceVat).toHaveBeenCalledWith(227.2)
    expect(replace).toHaveBeenCalledTimes(1)
    const [rows, filledNet] = replace.mock.calls[0]
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ amount: 908.8, vat_rate: 0.25, account_number: '' })
    // The row is the total-first fill's: a later change of Fakturabelopp, Moms or the sats moves it.
    expect(filledNet).toBe(908.8)
    // Recomputed here in whole öre, not through the editor: net + moms is the
    // Fakturabelopp, and the moms is 25 % of the net.
    const [netOre, vatOre, totalOre] = [rows[0].amount, 227.2, 1136].map((kr) => Math.round(roundOre(kr) * 100))
    expect(netOre + vatOre).toBe(totalOre)
    expect(netOre * 25).toBe(vatOre * 100)
  })

  it('books the whole total on one row at 0 % for a company that is not momsregistrerad', () => {
    const replace = vi.fn()
    const apply = captureApply(vi.fn(), { replace, vatRegistered: false })
    apply(item({ invoice, totals: { total: 1136, subtotal: null, vatAmount: 227.2 }, lineItems: readLines }))
    const [rows, filledNet] = replace.mock.calls[0]
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ amount: 1136, vat_rate: 0 })
    expect(filledNet).toBe(1136)
  })

  it('keeps a row per read line when the reading has no total, and touches neither total field', () => {
    const onInvoiceTotal = vi.fn()
    const onInvoiceVat = vi.fn()
    const replace = vi.fn()
    const apply = captureApply(onInvoiceTotal, { onInvoiceVat, replace })
    apply(item({ invoice, totals: { total: null, subtotal: null, vatAmount: null }, lineItems: readLines }))
    const [rows, filledNet] = replace.mock.calls[0]
    expect(rows.map((row: { description: string; amount: number; vat_rate: number }) => [row.description, row.amount, row.vat_rate]))
      .toEqual([['Abonnemang', 299, 0.25], ['Surf', 250, 0.25], ['Samtal', 220, 0.25]])
    expect(filledNet).toBeNull()
    expect(onInvoiceTotal).not.toHaveBeenCalled()
    expect(onInvoiceVat).not.toHaveBeenCalled()
  })

  it('clears a Moms an earlier reading left when this one states a total and no moms', () => {
    const onInvoiceVat = vi.fn()
    const apply = captureApply(vi.fn(), { onInvoiceVat })
    apply(item({ invoice, totals: { total: 961.25, subtotal: null, vatAmount: null }, lineItems: readLines }))
    expect(onInvoiceVat).toHaveBeenCalledWith(null)
  })

  it('puts the plan account on the row, which carries the text of its largest read line', () => {
    const replace = vi.fn()
    const apply = captureApply(vi.fn(), { replace, prefillAccount: '5010' })
    apply(item({ invoice, totals: { total: 1136, subtotal: null, vatAmount: 227.2 }, lineItems: readLines }))
    expect(replace.mock.calls[0][0]).toEqual([
      expect.objectContaining({ account_number: '5010', description: 'Abonnemang', amount: 908.8, vat_rate: 0.25 }),
    ])
  })

  describe('an account the read lines name (set_inbox_extracted_data)', () => {
    // The reported receipt: an association's annual membership, 200 kr
    // without moms, whose line an agent put on 6982 (ej avdragsgill), while
    // the supplier's default account is 6981 (its deductible lab fee).
    const membership = {
      invoice,
      totals: { total: 200, subtotal: 200, vatAmount: 0 },
      lineItems: [{ description: 'Membership Subscription 1 år', quantity: 1, unitPrice: 200, lineTotal: 200, vatRate: 0, accountSuggestion: '6982' }],
    }

    it('opens the row on that account instead of leaving it empty for the supplier default', () => {
      const replace = vi.fn()
      captureApply(vi.fn(), { replace })(item(membership as unknown as Partial<InvoiceExtractionResult>))
      expect(replace.mock.calls[0][0]).toEqual([expect.objectContaining({ account_number: '6982', amount: 200, vat_rate: 0 })])
    })

    it('puts it before the Inkorg plan\'s account, as the MCP path puts it before the supplier default', () => {
      const replace = vi.fn()
      captureApply(vi.fn(), { replace, prefillAccount: '6981' })(item(membership as unknown as Partial<InvoiceExtractionResult>))
      expect(replace.mock.calls[0][0][0].account_number).toBe('6982')
    })

    describe('on lines of one sats', () => {
      const named = (accounts: Array<string | null>, total = 961.25) =>
        item({
          invoice,
          totals: { total, subtotal: null, vatAmount: total === 961.25 ? 192.25 : 227.2 },
          lineItems: readLines.map((line, index) => ({ ...line, accountSuggestion: accounts[index] })),
        })
      const opened = (accounts: Array<string | null>, total?: number) => {
        const replace = vi.fn()
        captureApply(vi.fn(), { replace, prefillAccount: '6200' })(named(accounts, total))
        const [rows, filledNet] = replace.mock.calls[0]
        return { rows: rows.map((row: { amount: number; account_number: string }) => [row.amount, row.account_number]), filledNet }
      }

      it('opens one row on the account they all name', () => {
        expect(opened(['6212', '6212', '6212']).rows).toEqual([[769, '6212']])
      })

      it('opens on the invoice\'s own lines when they name different accounts, or only some of them one: each line as MCP books it', () => {
        expect(opened(['6212', '6211', '6212'])).toEqual({ rows: [[299, '6212'], [250, '6211'], [220, '6212']], filledNet: null })
        expect(opened(['6212', null, '6212']).rows).toEqual([[299, '6212'], [250, '6200'], [220, '6212']])
      })

      it('stays one row on the plan\'s account when the lines do not add up to the invoice and cannot be offered', () => {
        // The reported telecom reading: the lines stop 174,75 kr short of the total.
        expect(opened(['6212', '6211', null], 1136).rows).toEqual([[908.8, '6200']])
      })
    })

    // Review on #4664: rows proposed again for a changed treatment took the
    // first account on screen (accountCarriedFrom), so a line that named none
    // got its sibling's, and accounts the reading set apart were merged.
    describe('when the treatment changes after the reading', () => {
      const options = { thresholdFor: undefined, chart: [], prefillAccount: null }
      const accountsOf = (rows: Array<{ amount: number; account_number: string }>) => rows.map((row) => [row.amount, row.account_number])
      const openedRows = (reading: InboxItemData, vatRegistered = true) => {
        const replace = vi.fn()
        captureApply(vi.fn(), { replace, vatRegistered })(reading)
        return replace.mock.calls[0][0] as SupplierInvoiceLineItem[]
      }

      const ordinary = { vatRegistered: true, reverseCharge: false }
      const reverseCharge = { vatRegistered: true, reverseCharge: true }
      const withTheEditorsSats = (rows: SupplierInvoiceLineItem[]) => rows.map((row) => ({ ...row, reverse_charge_rate: reverseChargeRateOf(row) }))
      // The rows as the hook puts them when the reading opens.
      const asOpened = (rows: SupplierInvoiceLineItem[], split: boolean) => ({ rows, split, accountsOfReading: true, opened: true })
      // 600 that names 6212 and 400 that names none, at 25 %: opened on the invoice's own lines.
      const partlyNamed = item({
        invoice,
        totals: { total: 1250, subtotal: null, vatAmount: 250 },
        lineItems: [
          { description: 'Licens', quantity: 1, unitPrice: 600, lineTotal: 600, vatRate: 25, accountSuggestion: '6212' },
          { description: 'Support', quantity: 1, unitPrice: 400, lineTotal: 400, vatRate: 25, accountSuggestion: null },
        ],
      })

      it('keeps a line that names no account empty when reverse charge comes on, not on its sibling\'s', () => {
        const reading = partlyNamed
        const rows = openedRows(reading)
        expect(accountsOf(rows)).toEqual([[600, '6212'], [400, '']])
        const onScreen = rows.map((row) => ({ ...row, reverse_charge_rate: reverseChargeRateOf(row) }))
        const after = readingRowsForNewTreatment(reading.extracted_data!, reverseCharge, asOpened(rows, true), onScreen, options)
        expect(accountsOf(after!.rows)).toEqual([[600, '6212'], [400, '']])
      })

      it('carries the person\'s own account through a change and back, never returning to the reading\'s', () => {
        const rows = openedRows(partlyNamed)
        // The person puts both lines on 6540.
        const picked = rows.map((row) => ({ ...row, account_number: '6540' }))
        const on = readingRowsForNewTreatment(partlyNamed.extracted_data!, reverseCharge, asOpened(rows, true), withTheEditorsSats(picked), options)
        expect(accountsOf(on!.rows)).toEqual([[600, '6540'], [400, '6540']])
        const off = readingRowsForNewTreatment(partlyNamed.extracted_data!, ordinary, on!, on!.rows, options)
        expect(accountsOf(off!.rows)).toEqual([[600, '6540'], [400, '6540']])
      })

      it('leaves the rows where the reading has none for the new treatment', () => {
        // Lines without amounts: the row comes from the moms the seller charged, and reverse charge has none.
        const withoutAmounts = item({
          invoice,
          totals: { total: 1250, subtotal: 1000, vatAmount: 250 },
          vatBreakdown: [{ rate: 25, base: 1000, amount: 250 }],
          lineItems: [{ description: 'Licens', quantity: 1, unitPrice: null, lineTotal: 0, vatRate: 25, accountSuggestion: '6212' }],
        })
        const rows = openedRows(withoutAmounts)
        expect(accountsOf(rows)).toEqual([[1000, '6212']])
        expect(readingRowsForNewTreatment(withoutAmounts.extracted_data!, reverseCharge, asOpened(rows, false), withTheEditorsSats(rows), options)).toBeNull()
      })

      it('leaves lines the person combined as one row', () => {
        // The toggle's combine: one row, on no account, since the lines differ.
        const combined = readingFormRows(partlyNamed.extracted_data!, ordinary, false, { thresholdFor: undefined, chart: [], accountFor: accountOfReading(null) })
        expect(accountsOf(combined.rows)).toEqual([[1000, '']])
        const put = { ...combined, accountsOfReading: true, opened: false }
        const after = readingRowsForNewTreatment(partlyNamed.extracted_data!, reverseCharge, put, withTheEditorsSats(combined.rows), options)
        expect(accountsOf(after!.rows)).toEqual([[1000, '']])
      })

      it('opens as the reading opens under the new treatment, so accounts set apart per sats are not merged onto the first', () => {
        // 800 at 25 % on 5460 and 500 at 6 % on 5800: a row per sats, each on its account.
        const reading = item({
          invoice,
          totals: { total: 1530, subtotal: null, vatAmount: 230 },
          lineItems: [
            { description: 'Varor', quantity: 1, unitPrice: 800, lineTotal: 800, vatRate: 25, accountSuggestion: '5460' },
            { description: 'Böcker', quantity: 1, unitPrice: 500, lineTotal: 500, vatRate: 6, accountSuggestion: '5800' },
          ],
        })
        const rows = openedRows(reading)
        expect(accountsOf(rows)).toEqual([[800, '5460'], [500, '5800']])
        const after = readingRowsForNewTreatment(reading.extracted_data!, { vatRegistered: false, reverseCharge: false }, asOpened(rows, false), rows, options)
        // Not one row of 1 530 on 5460: each line with its moms as cost, on the account it names.
        expect(accountsOf(after!.rows)).toEqual([[1000, '5460'], [530, '5800']])
        expect(after!.rows).toEqual(openedRows(reading, false))
      })

      it('goes back to a row per sats when the treatment changes again, as the reading opens there', () => {
        const reading = item({
          invoice,
          totals: { total: 1530, subtotal: null, vatAmount: 230 },
          lineItems: [
            { description: 'Varor', quantity: 1, unitPrice: 500, lineTotal: 500, vatRate: 25, accountSuggestion: '6212' },
            { description: 'Frakt', quantity: 1, unitPrice: 300, lineTotal: 300, vatRate: 25, accountSuggestion: '6212' },
            { description: 'Böcker', quantity: 1, unitPrice: 500, lineTotal: 500, vatRate: 6, accountSuggestion: null },
          ],
        })
        const unregistered = openedRows(reading, false)
        expect(unregistered).toHaveLength(3)
        const after = readingRowsForNewTreatment(reading.extracted_data!, ordinary, asOpened(unregistered, true), unregistered, options)
        expect(accountsOf(after!.rows)).toEqual([[800, '6212'], [500, '']])
        expect(after!.rows).toEqual(openedRows(reading))
      })

      it('carries an account that has changed since, as before', () => {
        const reading = item({
          invoice,
          totals: { total: 1250, subtotal: null, vatAmount: 250 },
          lineItems: [
            { description: 'Licens', quantity: 1, unitPrice: 600, lineTotal: 600, vatRate: 25, accountSuggestion: null },
            { description: 'Support', quantity: 1, unitPrice: 400, lineTotal: 400, vatRate: 25, accountSuggestion: null },
          ],
        })
        const rows = openedRows(reading)
        // The supplier's default landed on the one row meanwhile.
        const onScreen = rows.map((row) => ({ ...row, account_number: '6540', reverse_charge_rate: reverseChargeRateOf(row) }))
        const after = readingRowsForNewTreatment(reading.extracted_data!, reverseCharge, asOpened(rows, false), onScreen, options)
        expect(after!.rows.every((row) => row.account_number === '6540')).toBe(true)
      })
    })
  })

  // Review round 1, finding 5: a row without a text is refused by the API
  // ("Item description is required").
  it('names a row whose read lines had no text after its account, by the company\'s own chart first', () => {
    const untexted = readLines.map((li) => ({ ...li, description: '' }))
    const reading = item({ invoice, totals: { total: 1136, subtotal: null, vatAmount: 227.2 }, lineItems: untexted })
    const replace = vi.fn()
    // 4011 is an account the company added: no reference chart knows it.
    captureApply(vi.fn(), { replace, prefillAccount: '4011', accounts: [{ account_number: '4011', account_name: 'Inköp reservdelar' }] })(reading)
    expect(replace.mock.calls[0][0][0]).toMatchObject({ account_number: '4011', description: 'Inköp reservdelar' })
    captureApply(vi.fn(), { replace, prefillAccount: '5010' })(reading)
    expect(replace.mock.calls[1][0][0]).toMatchObject({ account_number: '5010', description: 'Lokalkostnader' })
  })

  // Two documents from one new supplier were read before the supplier had a
  // card, so neither has a match stored. The first one creates the card.
  describe('a document read before its supplier had a card', () => {
    const second = { supplier: { name: 'Testbrand AB', orgNumber: '5566778899', vatNumber: null } } as unknown as Partial<InvoiceExtractionResult>
    const created = { id: 'card-1', name: 'Testbrand AB', org_number: '556677-8899', vat_number: null, supplier_type: 'swedish_business' }
    const other = { id: 'card-2', name: 'Elnät AB', org_number: '5560125790', vat_number: null, supplier_type: 'swedish_business' }

    it('opens on the card the first document created', () => {
      const setValue = vi.fn()
      const onFieldPrefilled = vi.fn()
      captureApply(vi.fn(), { setValue, onFieldPrefilled, suppliers: [other, created] as never })(item(second))
      expect(setValue).toHaveBeenCalledWith('supplier_id', 'card-1')
      expect(onFieldPrefilled).toHaveBeenCalledWith('supplier_id')
    })

    it('opens on it where the stored match is a card that has been archived since', () => {
      const setValue = vi.fn()
      captureApply(vi.fn(), { setValue, suppliers: [other, created] as never })({ ...item(second), matched_supplier_id: 'archived-card' })
      expect(setValue).toHaveBeenCalledWith('supplier_id', 'card-1')
    })

    it('keeps the stored match before what the reading names', () => {
      const setValue = vi.fn()
      captureApply(vi.fn(), { setValue, suppliers: [other, created] as never })({ ...item(second), matched_supplier_id: 'card-2' })
      expect(setValue).toHaveBeenCalledWith('supplier_id', 'card-2')
    })

    it('leaves the supplier empty when no card is the one the reading names', () => {
      const setValue = vi.fn()
      const apply = captureApply(vi.fn(), { setValue, suppliers: [other] as never })
      apply(item(second))
      apply(item({ supplier: null } as unknown as Partial<InvoiceExtractionResult>))
      expect(setValue).not.toHaveBeenCalledWith('supplier_id', expect.anything())
    })

    // The form's supplier list is kept for the session: a card made since by
    // one click in the Inkorg or by an approved proposal is not in it yet.
    it('has the list read again when the card is not in it, and is matched against the new one', () => {
      const refreshSuppliers = vi.fn(async () => undefined)
      captureApply(vi.fn(), { refreshSuppliers, suppliers: [other] as never })(item(second))
      expect(refreshSuppliers).toHaveBeenCalledTimes(1)
      expect(supplierOfReading(item(second), [other, created] as never)?.id).toBe('card-1')
      // The card the document was matched to, made since the list was read.
      expect(supplierOfReading({ ...item({}), matched_supplier_id: 'card-1' }, [other, created] as never)?.id).toBe('card-1')
    })

    it('does not read the list again when the card is in it', () => {
      const refreshSuppliers = vi.fn(async () => undefined)
      captureApply(vi.fn(), { refreshSuppliers, suppliers: [other, created] as never })(item(second))
      expect(refreshSuppliers).not.toHaveBeenCalled()
    })
  })

  describe('a foreign seller that charged moms anyway (919,20 + 229,80 = 1 149,00)', () => {
    const charged = {
      invoice: { ...invoice, currency: 'EUR' },
      totals: { total: 1149, subtotal: null, vatAmount: 229.8 },
      lineItems: [{ description: 'Licens', quantity: 1, unitPrice: 919.2, lineTotal: 919.2, vatRate: 25, accountSuggestion: null }],
    }
    const foreign = [{ id: 's1', supplier_type: 'eu_business' }, { id: 's2', supplier_type: 'swedish_business' }] as never

    it('opens for reverse charge when the reading selects the foreign supplier: the lines\' net, never the fill\'s row', () => {
      // The supplier effect switches reverse charge on a render after the
      // reading: the rows are proposed for it already.
      const replace = vi.fn()
      const apply = captureApply(vi.fn(), { replace, suppliers: foreign })
      apply({ ...item(charged), matched_supplier_id: 's1' })
      const [rows, filledNet] = replace.mock.calls[0]
      expect(rows).toEqual([expect.objectContaining({ description: 'Licens', amount: 919.2 })])
      expect(filledNet).toBeNull()
    })

    it('opens as an ordinary invoice for a Swedish supplier: the row is the fill\'s', () => {
      const replace = vi.fn()
      const apply = captureApply(vi.fn(), { replace, suppliers: foreign })
      apply({ ...item(charged), matched_supplier_id: 's2' })
      const [rows, filledNet] = replace.mock.calls[0]
      expect(rows).toEqual([expect.objectContaining({ amount: 919.2, vat_rate: 0.25 })])
      expect(filledNet).toBe(919.2)
    })

    it('takes reverse charge as the form has it when the reading\'s supplier is the one already chosen', () => {
      // The person picked the foreign supplier, then switched reverse charge
      // off by hand: nothing switches it on again, so the reading is not
      // proposed for it.
      const replace = vi.fn()
      const formValues = { supplier_id: 's1', reverse_charge: false }
      const getValues = vi.fn((name?: keyof typeof formValues) => (name ? formValues[name] : formValues)) as never
      const apply = captureApply(vi.fn(), { replace, suppliers: foreign, getValues })
      apply({ ...item(charged), matched_supplier_id: 's1' })
      expect(replace.mock.calls[0][1]).toBe(919.2)
    })

    // The other order: the reading first, the foreign supplier picked after
    // it. When reverse charge turns on, the hook's effect puts what
    // readingRowsForNewTreatment answers, and the form's fill asks
    // totalFirstFill. No test in this repo mounts a component, so the effect
    // itself is not run here: its two decisions are.
    describe('when the supplier is picked after the reading', () => {
      const reading = charged as unknown as InvoiceExtractionResult
      const options = { thresholdFor: undefined, chart: [] }
      const ordinary = readingFormRows(reading, { vatRegistered: true, reverseCharge: false }, false, { ...options, accountFor: () => '' })
      const reverseCharge = { vatRegistered: true, reverseCharge: true }

      it('first opens as an ordinary invoice, on a row that is the fill\'s', () => {
        expect(ordinary.rows).toEqual([expect.objectContaining({ amount: 919.2, vat_rate: 0.25 })])
        expect(ordinary.filledNet).toBe(919.2)
      })

      it('is proposed again for reverse charge while its rows stand as put: the lines\' net, not the fill\'s row', () => {
        // The supplier's default account has landed on the row meanwhile.
        const onScreen = ordinary.rows.map((row) => ({ ...row, account_number: '6540' }))
        const again = readingRowsForNewTreatment(reading, reverseCharge, ordinary, onScreen, { ...options, prefillAccount: null })
        expect(again?.rows).toEqual([expect.objectContaining({ description: 'Licens', amount: 919.2, account_number: '6540' })])
        expect(again?.filledNet).toBeNull()
      })

      it('is left as it stands once the person has changed a row, and the fill leaves it too: 919,20 never becomes 1 149,00', () => {
        const onScreen = ordinary.rows.map((row) => ({ ...row, description: 'Licens, november' }))
        expect(readingRowsForNewTreatment(reading, reverseCharge, ordinary, onScreen, { ...options, prefillAccount: null })).toBeNull()
        // The row is still the amount the fill was handed, and under reverse
        // charge the fill's net is the whole Fakturabelopp.
        const fillNet = rowNetFromInvoiceTotals({ total: 1149, vat: null, rate: 0.25, reverseCharge: true })
        expect(fillNet).toBe(1149)
        expect(totalFirstFill({ amount: 919.2, net: fillNet, filled: ordinary.filledNet, fromReading: true, reverseCharge: true })).toBeNull()
      })

      it('makes up no lost line from the totals under reverse charge: the rows are the lines\' sums in either order', () => {
        // Read as an ordinary invoice the lost line came from the totals
        // (908,80); for reverse charge it is the lines' 769,00, as a row per line showed.
        const lost = { invoice, totals: { total: 1136, subtotal: null, vatAmount: 227.2 }, lineItems: readLines } as unknown as InvoiceExtractionResult
        const first = readingFormRows(lost, { vatRegistered: true, reverseCharge: false }, false, { ...options, accountFor: () => '' })
        expect(first.rows[0].amount).toBe(908.8)
        const after = readingRowsForNewTreatment(lost, reverseCharge, first, first.rows, { ...options, prefillAccount: null })
        const known = readingFormRows(lost, reverseCharge, false, { ...options, accountFor: () => '' })
        expect(after?.rows.map((row) => row.amount)).toEqual([769])
        expect(after?.rows).toEqual(known.rows)
      })

      // The browser proof of 2026-11-18 showed the test above was fed rows the
      // real form never holds at that moment: by the time reverse charge is on,
      // the editor has given each row on screen its default reverse-charge
      // sats (reverseChargeRateOf, the form's own doing). The rows then stayed
      // 908,80 for a momsregistrerad company, with the supplier picked after
      // the reading and with the switch under Förval alike.
      describe('with the rows as the form holds them once reverse charge is on', () => {
        const lost = { invoice, totals: { total: 1136, subtotal: null, vatAmount: 227.2 }, lineItems: readLines } as unknown as InvoiceExtractionResult
        const first = readingFormRows(lost, { vatRegistered: true, reverseCharge: false }, false, { ...options, accountFor: () => '' })
        /** What the editor does to the rows on screen when reverse charge is switched on. */
        const withTheEditorsSats = (rows: typeof first.rows) => rows.map((row) => ({ ...row, reverse_charge_rate: reverseChargeRateOf(row) }))
        const nameOf = () => ''

        it('gives the reported reading the same rows in either order: 769,00, the lines\' net', () => {
          expect(first.rows.map((row) => row.amount)).toEqual([908.8])
          const after = readingRowsForNewTreatment(lost, reverseCharge, first, withTheEditorsSats(first.rows), { ...options, prefillAccount: null })
          // The supplier known first: put for reverse charge, with the sats the editor leaves as it is.
          const known = readingFormRows(lost, reverseCharge, false, { ...options, accountFor: () => '' })
          expect(withTheEditorsSats(known.rows)).toEqual(known.rows)
          expect(after?.rows.map((row) => row.amount)).toEqual([769])
          expect(after?.rows).toEqual(known.rows)
          expect(after?.filledNet).toBeNull()
        })

        it('offers the split under reverse charge in either order, until the person edits a row', () => {
          const known = readingFormRows(lost, reverseCharge, false, { ...options, accountFor: () => '' })
          expect(known.lineCount).toBe(3)
          const onScreen = withTheEditorsSats(known.rows)
          expect(rowsStandAsPut(onScreen, known.rows, nameOf)).toBe(true)
          const after = readingRowsForNewTreatment(lost, reverseCharge, first, withTheEditorsSats(first.rows), { ...options, prefillAccount: null })
          expect(after && rowsStandAsPut(after.rows, after.rows, nameOf)).toBe(true)
          expect(rowsStandAsPut(onScreen.map((row) => ({ ...row, amount: 800 })), known.rows, nameOf)).toBe(false)
        })

        it('goes back to the ordinary row when reverse charge is switched off again', () => {
          const on = readingRowsForNewTreatment(lost, reverseCharge, first, withTheEditorsSats(first.rows), { ...options, prefillAccount: null })
          if (!on) throw new Error('not proposed for reverse charge')
          const off = readingRowsForNewTreatment(lost, { vatRegistered: true, reverseCharge: false }, on, on.rows, { ...options, prefillAccount: null })
          expect(off?.rows.map((row) => [row.amount, row.vat_rate])).toEqual([[908.8, 0.25]])
          expect(off?.filledNet).toBe(908.8)
          // No reverse-charge sats travels onto an ordinary invoice's rows.
          expect(off?.rows[0]).not.toHaveProperty('reverse_charge_rate')
        })

        it('keeps a reduced Swedish sats: a 12 % line self-assesses at 12 % in either order', () => {
          const reduced = {
            invoice,
            totals: { total: 1120, subtotal: null, vatAmount: 120 },
            lineItems: [{ description: 'Livsmedel', quantity: 1, unitPrice: 900, lineTotal: 900, vatRate: 12, accountSuggestion: null }],
          } as unknown as InvoiceExtractionResult
          const opened = readingFormRows(reduced, { vatRegistered: true, reverseCharge: false }, false, { ...options, accountFor: () => '' })
          expect(opened.rows.map((row) => [row.amount, row.vat_rate])).toEqual([[1000, 0.12]])
          const after = readingRowsForNewTreatment(reduced, reverseCharge, opened, withTheEditorsSats(opened.rows), { ...options, prefillAccount: null })
          const known = readingFormRows(reduced, reverseCharge, false, { ...options, accountFor: () => '' })
          expect(after?.rows).toEqual(known.rows)
          expect(after?.rows.map((row) => [row.amount, row.reverse_charge_rate])).toEqual([[900, 0.12]])
        })

        // Issue #227: a line read at 0 % (or at a rate that is not Swedish)
        // got a reverse-charge sats of 0 once reverse charge came on after
        // the rows, which the sats select cannot show and the API refuses.
        it('gives a line read at 0 % or at a foreign rate 25 % in either order, never 0', () => {
          for (const vatRate of [0, 20]) {
            const unrated = {
              invoice,
              totals: { total: 900, subtotal: 900, vatAmount: 0 },
              lineItems: [{ description: 'Hosting', quantity: 1, unitPrice: 900, lineTotal: 900, vatRate, accountSuggestion: null }],
            } as unknown as InvoiceExtractionResult
            const opened = readingFormRows(unrated, { vatRegistered: true, reverseCharge: false }, false, { ...options, accountFor: () => '' })
            expect(opened.rows.map((row) => [row.amount, row.vat_rate])).toEqual([[900, 0]])
            const onScreen = withTheEditorsSats(opened.rows)
            expect(onScreen.map((row) => row.reverse_charge_rate)).toEqual([0.25])
            // Still the reading's rows: what the editor gave them is no edit.
            expect(rowsStandAsPut(onScreen, opened.rows, nameOf)).toBe(true)
            const after = readingRowsForNewTreatment(unrated, reverseCharge, opened, onScreen, { ...options, prefillAccount: null })
            const known = readingFormRows(unrated, reverseCharge, false, { ...options, accountFor: () => '' })
            expect(known.rows.map((row) => [row.amount, row.reverse_charge_rate])).toEqual([[900, 0.25]])
            expect(after?.rows).toEqual(known.rows)
          }
        })

        it('gives the rows their default again when reverse charge is switched off and on by hand', () => {
          const reduced = {
            invoice,
            totals: { total: 1500, subtotal: null, vatAmount: null },
            lineItems: [
              { description: 'Livsmedel', quantity: 1, unitPrice: 900, lineTotal: 900, vatRate: 12, accountSuggestion: null },
              { description: 'Frakt', quantity: 1, unitPrice: 600, lineTotal: 600, vatRate: 0, accountSuggestion: null },
            ],
          } as unknown as InvoiceExtractionResult
          const known = readingFormRows(reduced, reverseCharge, false, { ...options, accountFor: () => '' })
          const off = readingRowsForNewTreatment(reduced, { vatRegistered: true, reverseCharge: false }, known, known.rows, { ...options, prefillAccount: null })
          if (!off) throw new Error('not proposed for an ordinary invoice')
          const on = readingRowsForNewTreatment(reduced, reverseCharge, off, withTheEditorsSats(off.rows), { ...options, prefillAccount: null })
          expect(on?.rows.map((row) => [row.vat_rate, row.reverse_charge_rate])).toEqual([[0.12, 0.12], [0, 0.25]])
          expect(on?.rows).toEqual(known.rows)
        })

        it('proposes the rows again for a company that is not momsregistrerad after the editor has booked their moms as cost', () => {
          // Lines read without a sats under a total of 1 000,00 (review round 2, N1).
          const unrated = {
            invoice,
            totals: { total: 1000, subtotal: null, vatAmount: 0 },
            lineItems: [
              { description: 'Konsulttimmar', quantity: 1, unitPrice: 700, lineTotal: 700, vatRate: null, accountSuggestion: null },
              { description: 'Licens', quantity: 1, unitPrice: 300, lineTotal: 300, vatRate: null, accountSuggestion: null },
            ],
          } as unknown as InvoiceExtractionResult
          const ordinary = { vatRegistered: false, reverseCharge: false }
          const reverse = { vatRegistered: false, reverseCharge: true }
          const opened = readingFormRows(unrated, ordinary, false, { ...options, accountFor: () => '' })
          expect(opened.rows.map((row) => [row.amount, row.vat_rate])).toEqual([[1000, 0]])
          const on = readingRowsForNewTreatment(unrated, reverse, opened, opened.rows, { ...options, prefillAccount: null })
          if (!on) throw new Error('not proposed for reverse charge')
          expect(on.rows.map((row) => [row.amount, row.vat_rate])).toEqual([[1000, 0.25]])
          // The editor's zeroing then shows 1 250,00 at 0 %, as on main.
          const zeroed = on.rows.map((row) => ({ ...row, amount: roundOre(row.amount * 1.25), vat_rate: 0 }))
          expect(zeroed.map((row) => row.amount)).toEqual([1250])
          // Still the reading's rows: the split is offered, and switching back proposes the ordinary row.
          expect(rowsStandAsPut(zeroed, on.rows, nameOf, false)).toBe(true)
          const off = readingRowsForNewTreatment(unrated, ordinary, on, zeroed, { ...options, prefillAccount: null })
          expect(off?.rows.map((row) => [row.amount, row.vat_rate])).toEqual([[1000, 0]])
        })
      })
    })
  })

  // Review round 1, finding 4: "Dela upp" and "Slå ihop" replayed the reading
  // over what the person had changed. The link is offered only while the
  // rows on screen are what the reading (or the last toggle) put there.
  describe('a purchase under a VAT registration in another country (1 000,00 + 21 % = 1 210,00)', () => {
    const NL = [0.21, 0.09]
    const dutch = {
      invoice: { ...invoice, currency: 'EUR' },
      totals: { total: 1210, subtotal: 1000, vatAmount: 210 },
      lineItems: [{ description: 'Varor', quantity: 1, unitPrice: 1000, lineTotal: 1000, vatRate: 21, accountSuggestion: null }],
    }
    const reading = dutch as unknown as InvoiceExtractionResult
    const options = { thresholdFor: undefined, chart: [], prefillAccount: null }
    const localVat = { vatRegistered: true, reverseCharge: false, ratesAbroad: NL }

    it('opens on the document\'s net and rate where the person has chosen the registration already', () => {
      // The hook reads the choice in an effect, which a server render does not run: the proposal is asked directly.
      const { rows, filledNet } = readingFormRows(reading, localVat, false, { ...options, accountFor: () => '' })
      expect(rows).toEqual([expect.objectContaining({ amount: 1000, vat_rate: 0.21 })])
      expect(rows[0]).not.toHaveProperty('reverse_charge_rate')
      expect(filledNet).toBe(1000)
    })

    it('is proposed again when the registration is suggested after the foreign supplier switched reverse charge on', () => {
      const replace = vi.fn()
      const onInvoiceVat = vi.fn()
      const foreign = [{ id: 's1', supplier_type: 'eu_business' }] as never
      captureApply(vi.fn(), { replace, onInvoiceVat, suppliers: foreign })({ ...item(dutch), matched_supplier_id: 's1' })
      const opened = replace.mock.calls[0][0] as SupplierInvoiceLineItem[]
      // 21 % is no Swedish sats: read as a Swedish reverse charge the row had 0 % and self-assessed at 25 %.
      expect(opened).toEqual([expect.objectContaining({ amount: 1000, vat_rate: 0, reverse_charge_rate: 0.25 })])
      expect(onInvoiceVat).toHaveBeenCalledWith(210)

      const put = { rows: opened, split: false, accountsOfReading: true, opened: true }
      const again = readingRowsForNewTreatment(reading, localVat, put, opened, options)
      expect(again?.rows).toEqual([expect.objectContaining({ amount: 1000, vat_rate: 0.21 })])
      expect(again?.rows[0]).not.toHaveProperty('reverse_charge_rate')

      // And back to Sweden, as it opened.
      const back = readingRowsForNewTreatment(reading, { vatRegistered: true, reverseCharge: true }, again!, again!.rows, options)
      expect(back?.rows).toEqual(opened)
    })

    it('takes the VAT out of the cost again for a company without a Swedish VAT registration', () => {
      const cost = readingFormRows(reading, { vatRegistered: false, reverseCharge: false }, false, { ...options, accountFor: () => '' })
      expect(cost.rows).toEqual([expect.objectContaining({ amount: 1210, vat_rate: 0 })])
      const again = readingRowsForNewTreatment(reading, localVat, cost, cost.rows, options)
      expect(again?.rows).toEqual([expect.objectContaining({ amount: 1000, vat_rate: 0.21 })])
    })

    it('takes the row back to the invoice\'s amount where the editor had grossed it up for such a company', () => {
      // A foreign supplier and no rate on the document: the row opens at 1 000 and 25 %, which the editor makes 1 250 at 0 %.
      const none = { vatRegistered: false, reverseCharge: true }
      const unrated = { ...dutch, totals: { total: 1000, subtotal: 1000, vatAmount: null }, lineItems: [{ ...dutch.lineItems[0], vatRate: null }] } as unknown as InvoiceExtractionResult
      const put = readingFormRows(unrated, none, false, { ...options, accountFor: () => '' })
      expect(put.rows).toEqual([expect.objectContaining({ amount: 1000, vat_rate: 0.25 })])
      const zeroed = put.rows.map((row) => ({ ...row, amount: 1250, vat_rate: 0 }))
      const owed = { vatRegistered: true, reverseCharge: true, ratesAbroad: NL }
      const abroad = readingRowsForNewTreatment(unrated, owed, put, zeroed, { ...options, was: none })
      expect(abroad?.rows).toEqual([expect.objectContaining({ amount: 1000, reverse_charge_rate: 0.21 })])
      // Under the registration already, 1 250 at 0 % is what the person typed.
      expect(readingRowsForNewTreatment(unrated, { ...owed, reverseCharge: false }, put, zeroed, { ...options, was: owed })).toBeNull()
    })

    it('self-assesses at the country\'s rate where the company owes the VAT, and leaves rows the person changed', () => {
      const uncharged = { ...reading, totals: { total: 1000, subtotal: 1000, vatAmount: 0 }, lineItems: [{ ...reading.lineItems[0], vatRate: 0 }] }
      const swedish = { vatRegistered: true, reverseCharge: true }
      const put = readingFormRows(uncharged, swedish, false, { ...options, accountFor: () => '' })
      const owed = { vatRegistered: true, reverseCharge: true, ratesAbroad: NL }
      const again = readingRowsForNewTreatment(uncharged, owed, put, put.rows, options)
      expect(again?.rows).toEqual([expect.objectContaining({ amount: 1000, vat_rate: 0, reverse_charge_rate: 0.21 })])

      const changed = put.rows.map((row) => ({ ...row, amount: 900 }))
      expect(readingRowsForNewTreatment(uncharged, owed, put, changed, options)).toBeNull()
    })

    it('leaves a rate the person has corrected when the purchase moves to a country that has the corrected one', () => {
      const read = {
        ...dutch, totals: { total: 1090, subtotal: 1000, vatAmount: 90 }, lineItems: [{ ...dutch.lineItems[0], vatRate: 9 }],
      } as unknown as InvoiceExtractionResult
      const put = readingFormRows(read, localVat, false, { ...options, accountFor: () => '' })
      expect(put.rows).toEqual([expect.objectContaining({ amount: 1000, vat_rate: 0.09 })])
      const belgian = { ...localVat, ratesAbroad: [0.21, 0.12, 0.06] }
      const corrected = put.rows.map((row) => ({ ...row, vat_rate: 0.21 }))
      expect(readingRowsForNewTreatment(read, belgian, put, corrected, { ...options, was: localVat })).toBeNull()
      expect(readingRowsForNewTreatment(read, belgian, put, put.rows, { ...options, was: localVat })?.rows).toHaveLength(1)
      // From then on they are the person's own. Asked again on the way back they would pass for the
      // reading's, whose 9 % is 21 % in Belgium, and the correction would be lost.
      expect(readingRowsStand(corrected, put, [], belgian, localVat)).toBe(false)
      expect(readingRowsStand(corrected, put, [], localVat, belgian)).toBe(true)
    })

    it('leaves two rates abroad as they stand when one row in Sweden would take the account chosen for one of them', () => {
      const twoRates = {
        ...dutch,
        totals: { total: 1755, subtotal: 1500, vatAmount: 255 },
        lineItems: [dutch.lineItems[0], { ...dutch.lineItems[0], description: 'Transport', unitPrice: 500, lineTotal: 500, vatRate: 9 }],
      } as unknown as InvoiceExtractionResult
      const swedish = { vatRegistered: true, reverseCharge: true }
      const put = { ...readingFormRows(twoRates, localVat, false, { ...options, accountFor: () => '' }), accountsOfReading: true, opened: true }
      expect(put.rows.map((row) => row.vat_rate)).toEqual([0.21, 0.09])
      const chosen = (...accounts: string[]) => put.rows.map((row, index) => ({ ...row, account_number: accounts[index] }))

      expect(readingRowsForNewTreatment(twoRates, swedish, put, chosen('4010', '5710'), options)).toBeNull()
      const shared = readingRowsForNewTreatment(twoRates, swedish, put, chosen('4010', '4010'), options)
      expect(shared?.rows).toEqual([expect.objectContaining({ amount: 1500, account_number: '4010' })])
      expect(readingRowsForNewTreatment(twoRates, swedish, put, put.rows, options)?.rows).toHaveLength(1)
    })

    it('spreads the cost over a stated service period also where the company owes the VAT, which a Swedish reverse charge never does', () => {
      const period = {
        ...reading,
        invoice: { ...reading.invoice, currency: 'SEK', servicePeriodStart: '2026-10-01', servicePeriodEnd: '2026-12-31' },
        totals: { total: 60000, subtotal: 60000, vatAmount: 0 },
        lineItems: [{ ...reading.lineItems[0], unitPrice: 60000, lineTotal: 60000, vatRate: 0 }],
      } as unknown as InvoiceExtractionResult
      const rowOptions = { chart: [], accountFor: () => '5010', thresholdFor: () => 0 }
      const at = (treatment: { ratesAbroad?: number[] }) =>
        readingFormRows(period, { vatRegistered: true, reverseCharge: true, ...treatment }, false, rowOptions).rows[0]
      expect(at({}).accrual_balance_account).toBeUndefined()
      expect(at({ ratesAbroad: NL })).toMatchObject({ accrual_period_start: '2026-10-01', accrual_period_end: '2026-12-31' })
    })
  })

  describe('the rows the reading put, against the rows on screen', () => {
    const reading = {
      invoice: { ...invoice, servicePeriodStart: '2026-11-01', servicePeriodEnd: '2027-10-31' },
      totals: { total: 7500, subtotal: 6000, vatAmount: 1500 },
      lineItems: [
        { description: 'Licens', quantity: 1, unitPrice: 3600, lineTotal: 3600, vatRate: 25, accountSuggestion: null },
        { description: 'Support', quantity: 1, unitPrice: 2400, lineTotal: 2400, vatRate: 25, accountSuggestion: null },
      ],
      vatBreakdown: [],
    } as unknown as InvoiceExtractionResult
    const treatment = { vatRegistered: true, reverseCharge: false }
    const nameOf = (account: string) => (account === '6540' ? 'IT-tjänster' : '')
    const put = (split: boolean, accountFor: () => string = () => '') =>
      readingFormRows(reading, treatment, split, { thresholdFor: () => 5000, accountFor, chart: [] })

    it('opens combined with periodisering on the summed row, and offers the two lines', () => {
      const combined = put(false)
      expect(combined.rows).toEqual([
        expect.objectContaining({ description: 'Licens', amount: 6000, accrual_period_start: '2026-11-01', accrual_period_end: '2027-10-31' }),
      ])
      expect(combined).toMatchObject({ split: false, lineCount: 2, filledNet: 6000 })
      const split = put(true)
      expect(split.rows.map((row) => [row.description, row.amount])).toEqual([['Licens', 3600], ['Support', 2400]])
      expect(split).toMatchObject({ split: true, lineCount: 2, filledNet: null })
      // The limit is measured on the invoice: its two lines carry the periodisering the summed row does.
      expect(split.rows.map((row) => [row.accrual_period_start, row.accrual_period_end, row.accrual_balance_account])).toEqual([
        ['2026-11-01', '2027-10-31', '1790'],
        ['2026-11-01', '2027-10-31', '1790'],
      ])
    })

    it('still stands as put after the supplier\'s default account has landed on the rows', () => {
      // The account is the form's doing, not the person's, and a swap carries it.
      const split = put(true).rows
      expect(rowsStandAsPut(split.map((row) => ({ ...row, account_number: '6540' })), split, nameOf)).toBe(true)
    })

    it.each([
      ['an amount corrected from 2 400 to 2 450', { amount: 2450 }],
      ['a periodisering set on a row', { accrual_period_start: '2026-11-01', accrual_period_end: '2026-12-31', accrual_balance_account: '1790' }],
      ['a dimension', { dimensions: { '1': 'STHLM' } }],
      ['a text', { description: 'Support, årsavtal' }],
    ])('no longer stands as put with %s, so the link is gone and nothing is replayed over it', (_what, change) => {
      const split = put(true).rows
      const onScreen = split.map((row, index) => (index === 1 ? { ...row, ...change } : row))
      expect(rowsStandAsPut(onScreen, split, nameOf)).toBe(false)
    })

    it('proposes no periodisering under reverse charge, where the editor clears it', () => {
      const reverse = readingFormRows(reading, { vatRegistered: true, reverseCharge: true }, false, { thresholdFor: () => 5000, accountFor: () => '', chart: [] })
      expect(reverse.rows[0].accrual_period_start).toBeUndefined()
      expect(reverse.filledNet).toBeNull()
    })
  })

  describe('periodisering from a stated service period', () => {
    const year = { ...invoice, servicePeriodStart: '2026-11-01', servicePeriodEnd: '2027-10-31' }
    const lines = [
      { description: 'Licens', quantity: 1, unitPrice: 3000, lineTotal: 3000, vatRate: 25, accountSuggestion: null },
      { description: 'Support', quantity: 1, unitPrice: 3000, lineTotal: 3000, vatRate: 25, accountSuggestion: null },
    ]

    it('opens on the row the lines are summed into, by the limit the invoice is held to', () => {
      const replace = vi.fn()
      const apply = captureApply(vi.fn(), { replace, accrualThresholdFor: () => 7000 })
      // A 6 000 kr invoice is under the 7 000 kr limit: nothing opens.
      apply(item({ invoice: year, totals: { total: 7500, subtotal: 6000, vatAmount: 1500 }, lineItems: lines }))
      expect(replace.mock.calls[0][0]).toEqual([expect.objectContaining({ amount: 6000, accrual_period_start: undefined })])

      // At the 5 000 kr limit the invoice is over it, though neither line is.
      const older = captureApply(vi.fn(), { replace, accrualThresholdFor: () => 5000 })
      older(item({ invoice: year, totals: { total: 7500, subtotal: 6000, vatAmount: 1500 }, lineItems: lines }))
      expect(replace.mock.calls[1][0]).toEqual([
        expect.objectContaining({
          amount: 6000,
          accrual_period_start: '2026-11-01',
          accrual_period_end: '2027-10-31',
          accrual_balance_account: '1790',
        }),
      ])
    })

    it('holds the invoice to the limit, never a row: rows of two satser open or stay closed together', () => {
      // 3 000 kr at 25 % and 3 000 kr at 6 %: two rows, a 6 000 kr invoice.
      const twoRates = {
        invoice: year,
        totals: { total: 6930, subtotal: 6000, vatAmount: 930 },
        lineItems: [lines[0], { ...lines[1], description: 'Tidning', vatRate: 6 }],
      } as unknown as InvoiceExtractionResult
      const rowsAt = (limit: number | null) =>
        readingFormRows(twoRates, { vatRegistered: true, reverseCharge: false }, false, { thresholdFor: () => limit, accountFor: () => '', chart: [] }).rows
      expect(rowsAt(5000).map((row) => [row.amount, row.accrual_period_start])).toEqual([[3000, '2026-11-01'], [3000, '2026-11-01']])
      expect(rowsAt(7000).map((row) => [row.amount, row.accrual_period_start])).toEqual([[3000, undefined], [3000, undefined]])
      // K3 has no limit.
      expect(rowsAt(null).every((row) => row.accrual_period_start === '2026-11-01')).toBe(true)
    })

    it('never lets a date that is not ISO reach the form', () => {
      const replace = vi.fn()
      const apply = captureApply(vi.fn(), { replace, accrualThresholdFor: () => 5000 })
      apply(item({
        invoice: { ...year, servicePeriodStart: '1 nov 2026' },
        totals: { total: 7500, subtotal: 6000, vatAmount: 1500 },
        lineItems: lines,
      }))
      expect(replace.mock.calls[0][0][0].accrual_period_start).toBeUndefined()
      expect(replace.mock.calls[0][0][0].accrual_period_end).toBeUndefined()
    })
  })
})

describe('ownRowAccrual: the row the editor makes for an invoice read without lines', () => {
  const invoice = { invoiceNumber: '1001', invoiceDate: '2026-10-31', dueDate: null, paymentReference: null, currency: 'SEK' }
  const stated = { ...invoice, servicePeriodStart: '2026-11-01', servicePeriodEnd: '2027-10-31' }
  // Read without lines: rowsFromReading proposes no rows, the editor keeps its own.
  const noLines = { invoice: stated, totals: { total: 12500, subtotal: 10000, vatAmount: 2500 }, lineItems: [] } as unknown as InvoiceExtractionResult
  const ordinary = { vatRegistered: true, reverseCharge: false }
  const form = { invoiceDate: '2026-10-31', currency: 'SEK', thresholdSek: 7000 }

  it('puts the stated period on the row that is the whole invoice, on the account its cost suggests', () => {
    expect(ownRowAccrual(noLines, ordinary, { amount: 10000, account: '6310' }, form)).toEqual({
      accrual_period_start: '2026-11-01',
      accrual_period_end: '2027-10-31',
      accrual_balance_account: '1730',
    })
    // No account chosen yet: the general 1790.
    expect(ownRowAccrual(noLines, ordinary, { amount: 10000, account: '' }, form)?.accrual_balance_account).toBe('1790')
  })

  it('gives none below the limit of the form\'s year, and any amount above zero under K3', () => {
    expect(ownRowAccrual(noLines, ordinary, { amount: 6999, account: '6310' }, form)).toBeNull()
    expect(ownRowAccrual(noLines, ordinary, { amount: 6999, account: '6310' }, { ...form, thresholdSek: 5000 })).not.toBeNull()
    expect(ownRowAccrual(noLines, ordinary, { amount: 400, account: '6310' }, { ...form, thresholdSek: null })).not.toBeNull()
    expect(ownRowAccrual(noLines, ordinary, { amount: 0, account: '6310' }, { ...form, thresholdSek: null })).toBeNull()
  })

  it('gives none under reverse charge, without a stated period of two months, or without a reading', () => {
    expect(ownRowAccrual(noLines, { vatRegistered: true, reverseCharge: true }, { amount: 10000, account: '6310' }, form)).toBeNull()
    const oneMonth = { ...noLines, invoice: { ...stated, servicePeriodEnd: '2026-11-30' } } as InvoiceExtractionResult
    expect(ownRowAccrual(oneMonth, ordinary, { amount: 10000, account: '6310' }, form)).toBeNull()
    const none = { ...noLines, invoice } as unknown as InvoiceExtractionResult
    expect(ownRowAccrual(none, ordinary, { amount: 10000, account: '6310' }, form)).toBeNull()
    expect(ownRowAccrual(null, ordinary, { amount: 10000, account: '6310' }, form)).toBeNull()
  })

  it('gives none where the reading proposes rows of its own: they carry theirs', () => {
    const withLines = {
      ...noLines,
      lineItems: [{ description: 'Licens', quantity: 1, unitPrice: 10000, lineTotal: 10000, vatRate: 25, accountSuggestion: null }],
    } as unknown as InvoiceExtractionResult
    expect(ownRowAccrual(withLines, ordinary, { amount: 10000, account: '6310' }, form)).toBeNull()
  })

  it('measures as the form stands: its invoice date decides the account, its rate the kronor', () => {
    // The period lies wholly before the form's invoice month: an upplupen kostnad.
    expect(ownRowAccrual(noLines, ordinary, { amount: 10000, account: '6310' }, { ...form, invoiceDate: '2027-11-05' })?.accrual_balance_account).toBe('2990')
    const euro = { ...form, currency: 'EUR' }
    expect(ownRowAccrual(noLines, ordinary, { amount: 500, account: '6310' }, { ...euro, exchangeRate: 11.5 })).toBeNull()
    expect(ownRowAccrual(noLines, ordinary, { amount: 700, account: '6310' }, { ...euro, exchangeRate: 11.5 })).not.toBeNull()
    // A rate the form does not have yet (an empty field parses to NaN): a person judges it.
    expect(ownRowAccrual(noLines, ordinary, { amount: 500, account: '6310' }, { ...euro, exchangeRate: NaN })).not.toBeNull()
  })
})

describe('accountAfterInvoiceWords', () => {
  const words = { itemId: 'item-a', moved: { '5616': '5612' } }

  it('moves the account while the item that read the words is on the form', () => {
    expect(accountAfterInvoiceWords('5616', words, 'item-a')).toBe('5612')
  })

  it('keeps an account the table does not list', () => {
    expect(accountAfterInvoiceWords('5611', words, 'item-a')).toBe('5611')
  })

  it("never moves an account on another item's words: an underlag removed and another uploaded", () => {
    expect(accountAfterInvoiceWords('5616', words, 'item-b')).toBe('5616')
  })

  it('moves nothing with no underlag on the form, or before any reading', () => {
    expect(accountAfterInvoiceWords('5616', words, null)).toBe('5616')
    expect(accountAfterInvoiceWords('5616', null, 'item-a')).toBe('5616')
  })
})
