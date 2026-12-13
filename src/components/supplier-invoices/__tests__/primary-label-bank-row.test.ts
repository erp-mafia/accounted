/**
 * GitHub #4662: with "Vem betalade?" on Företaget and no bank row known, the
 * supplier-invoice form's primary button said "Registrera & markera som
 * betald", while the click only opens the bank-row picker: nothing is
 * registered until a row is picked and confirmed
 * (use-supplier-invoice-submit.test.ts walks that). The button now says that
 * a choice comes first, and keeps "Registrera & markera som betald" for the
 * row the Inkorg already knows, the one case where the click registers and
 * settles. Components are not rendered in this suite (vitest runs in `node`),
 * so the wiring is pinned on the source and the copy on the message files.
 */
import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import sv from '@/messages/sv.json'
import en from '@/messages/en.json'

const read = (rel: string) => fs.readFileSync(path.resolve(__dirname, rel), 'utf8')
const form = read('../NewSupplierInvoiceForm.tsx')
const submit = read('../use-supplier-invoice-submit.ts')

describe('the primary button with Företaget', () => {
  it('promises registering and paying only when the row is known, and otherwise asks for the row', () => {
    const start = form.indexOf('const primaryLabel =')
    expect(start).toBeGreaterThan(-1)
    const label = form.slice(start, form.indexOf('\n\n', start))
    expect(label).toMatch(
      /watchedPayer === 'company'\s*\?\s*settlesNow\s*\?\s*t\('register_and_mark_paid'\)\s*:\s*t\('choose_bank_row'\)/,
    )
  })

  it('knows the row by the same rule as the click', () => {
    // The label: Företaget, with the row the Inkorg found.
    expect(form).toContain("const settlesNow = !!(settleWith && inboxItemId && watchedPayer === 'company')")
    // The click: that row is what the submit hook gets...
    expect(form).toContain('settleTransactionId: inboxItemId ? (settleWith?.transactionId ?? null) : null')
    // ...and it registers and settles with it; without it, the picker only opens.
    const branch = submit.slice(submit.indexOf("if (data.payer === 'company') {"))
    const known = branch.indexOf('if (settleTransactionId && inboxItemId) {')
    const picker = branch.indexOf('setShowBankPicker(true)')
    expect(known).toBeGreaterThan(-1)
    expect(picker).toBeGreaterThan(known)
    expect(branch.slice(known, picker)).toContain('handleRegisterAndSettle(data, settleTransactionId)')
  })
})

describe('choose bank row copy', () => {
  it.each([
    ['sv', sv.supplier_invoice_editor, 'Välj bankrad…'],
    ['en', en.supplier_invoice_editor, 'Choose bank row…'],
  ] as const)('%s says a choice comes first, and keeps the label for a known row', (_locale, messages, label) => {
    // The ellipsis: a choice follows before anything is registered.
    expect(messages.choose_bank_row).toBe(label)
    expect(messages.register_and_mark_paid).toBeTruthy()
    expect(messages.choose_bank_row).not.toMatch(/[–—]/)
  })
})
