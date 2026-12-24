/**
 * Registering a received självfaktura: all three of the document's dates are
 * fields side by side, the due date with its payment terms in days, and one
 * registered from the Inkorg leads back there. Components are not rendered in
 * this suite (vitest runs in `node`), so the wiring is pinned on the source
 * and the copy on the message files.
 */
import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import sv from '@/messages/sv.json'
import en from '@/messages/en.json'

const editor = fs.readFileSync(path.resolve(__dirname, '../InvoiceEditor.tsx'), 'utf8')

describe('the self-billing form shows the due date as its own field', () => {
  const issuer = editor.slice(editor.indexOf("ts('agreement_ref_label')"), editor.indexOf('/* ===== Detaljer: chips'))
  const details = editor.slice(editor.indexOf('/* ===== Detaljer: chips'), editor.indexOf('/* ===== Rader ===== */'))

  it('beside the invoice date and the received date, with the terms in days', () => {
    const order = ["register('invoice_date')", "register('due_date')", "register('received_date')"].map((field) => issuer.indexOf(field))
    expect(order.every((at) => at > -1)).toBe(true)
    expect(order).toEqual([...order].sort((a, b) => a - b))
    expect(issuer).toContain("ts('due_date_terms', { days: dueDays })")
  })

  it('once: Detaljer keeps the due date for every other document', () => {
    expect(details).toContain(') : isSelfBilled ? null : (')
    expect(issuer.match(/id="due_date"/g)).toHaveLength(1)
    expect(details.match(/id="due_date"/g)).toHaveLength(1)
  })

  it('a missing due date takes the focus straight to that field', () => {
    expect(editor).toContain("if (isSelfBilled && (name === 'invoice_date' || name === 'due_date' || name === 'received_date')) {")
  })
})

describe('a självfaktura registered from the Inkorg leads back there', () => {
  const submit = editor.slice(editor.indexOf('async function handleSelfBilledSubmit('), editor.indexOf('async function submitSelfBilled('))
  const linkedAt = submit.indexOf('if (linked?.ok) {')
  const backAt = submit.indexOf('router.replace(INKORG_HREF)')
  const failedAt = submit.indexOf("ts('inbox_link_failed_title')")
  const invoiceAt = submit.indexOf('router.replace(invoiceHref)')

  it('only once its document has left the Inkorg, with a link to the new invoice', () => {
    expect(linkedAt).toBeGreaterThan(-1)
    expect(backAt).toBeGreaterThan(linkedAt)
    expect(submit.match(/router\.replace\(INKORG_HREF\)/g)).toHaveLength(1)
    const back = submit.slice(linkedAt, backAt)
    expect(back).toContain('<Link href={invoiceHref}>')
    // The cached list still holds the document: dropped before the page reads it.
    expect(back).toContain('forgetToBookRows()')
  })

  it('else to the invoice: a document that was not attached, or no Inkorg document at all', () => {
    expect(failedAt).toBeGreaterThan(backAt)
    expect(invoiceAt).toBeGreaterThan(failedAt)
    expect(submit.match(/router\.replace\(invoiceHref\)/g)).toHaveLength(1)
  })
})

describe('the copy', () => {
  it.each([
    ['sv', sv],
    ['en', en],
  ] as const)('%s has the strings', (_locale, messages) => {
    for (const text of [
      messages.self_billing.due_date_terms,
      messages.self_billing.created_open_invoice,
      messages.invoice_editor_form.chip_currency,
    ]) {
      expect(typeof text).toBe('string')
      expect(text).not.toMatch(/[–—]/)
    }
    expect(messages.invoice_editor_form.chip_currency).toContain('{currency}')
    expect(messages.self_billing.due_date_terms).toContain('{days, plural,')
  })
})
