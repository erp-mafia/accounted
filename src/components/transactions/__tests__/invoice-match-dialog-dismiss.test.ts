/**
 * The match dialog's two ways on when the suggested supplier invoice is wrong:
 * turn the suggestion down, or book the row with no invoice. No component test
 * runner exists in this repo, so the dialog source and the messages are read
 * here, as invoice-match-dialog-payment-fee.test.ts does.
 */
import { describe, expect, it } from 'vitest'
import fs from 'fs'
import path from 'path'

const SRC = fs.readFileSync(path.resolve(__dirname, '../InvoiceMatchDialog.tsx'), 'utf8')
const PAGE = fs.readFileSync(path.resolve(__dirname, '../../../app/(dashboard)/transactions/page.tsx'), 'utf8')
const messages = (locale: 'sv' | 'en') =>
  JSON.parse(fs.readFileSync(path.resolve(__dirname, `../../../messages/${locale}.json`), 'utf8')) as Record<
    string,
    Record<string, string>
  >

describe('InvoiceMatchDialog: a wrong supplier invoice suggestion', () => {
  it('offers to turn down only the suggestion the row carries, never an invoice the person picked', () => {
    expect(SRC).toContain('transaction?.potential_supplier_invoice_id === supplierInvoiceId')
  })

  it('names the invoice the person saw, and takes it off the row', () => {
    expect(PAGE).toContain('/dismiss-supplier-suggestion`')
    expect(PAGE).toContain('body: JSON.stringify({ supplier_invoice_id: supplierInvoiceId })')
    expect(PAGE).toContain('potential_supplier_invoice_id: null, potential_supplier_invoice: undefined')
  })

  it('drops the read Att bokföra holds, which would still offer the pair with a one-press confirm', () => {
    const handler = PAGE.slice(PAGE.indexOf('async function handleDismissSupplierSuggestion()'))
    expect(handler.slice(0, handler.indexOf('setTransactions('))).toContain('forgetToBookRows()')
  })

  it('says it is dismissed only when it was, and keeps the dialog open until the answer', () => {
    expect(PAGE).toMatch(/cleared === false\) \{[^}]*t\('suggestion_dismiss_changed'\)[^}]*\}\)[^}]*refreshTransactions\(\)\s*return\s*\}\s*toast\(\{ title: t\('suggestion_dismissed_title'\)/)
    expect(PAGE).toContain('if (isDismissingSuggestion) return')
  })

  it('opens the category picker for the row from "Bokför utan matchning"', () => {
    expect(PAGE).toContain('onBookWithoutMatch={handleBookWithoutMatch}')
    expect(PAGE).toMatch(/function handleBookWithoutMatch\(\) \{[^}]*openCategoryDialog\(tx\)/)
  })

  it('ships the strings in both locales', () => {
    for (const locale of ['sv', 'en'] as const) {
      const all = messages(locale)
      for (const key of ['dismiss_suggestion', 'book_without_match']) expect(all.tx_invoice_match[key], `${locale}.${key}`).toBeTruthy()
      for (const key of ['suggestion_dismissed_title', 'suggestion_dismissed_description', 'suggestion_dismiss_changed']) expect(all.transactions[key], `${locale}.${key}`).toBeTruthy()
    }
  })
})
