/**
 * A supplier invoice from the inbox with pension premiums flagged for
 * särskild löneskatt: the approval books 7533 D / 2514 K on top of the
 * invoice rows, so the review states that pair. A review that showed only
 * the rows read as if the tax were missing, and a correct proposal was
 * rejected for it.
 */
import { describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const state = vi.hoisted(() => ({ locale: 'sv' as 'sv' | 'en' }))

vi.mock('next-intl', async () => {
  const { createTranslator } = await vi.importActual<typeof import('next-intl')>('next-intl')
  const messages = { sv: (await import('@/messages/sv.json')).default, en: (await import('@/messages/en.json')).default }
  return {
    useTranslations: (namespace: string) => {
      const t = createTranslator({ locale: state.locale, messages: messages[state.locale], namespace: namespace as never }) as unknown as {
        (key: string, values?: Record<string, unknown>): string
        has: (key: string) => boolean
      }
      return Object.assign((key: string, values?: Record<string, unknown>) => t(key, values), { has: (key: string) => t.has(key) })
    },
    useLocale: () => state.locale,
  }
})

const { OperationPreview } = await import('../OperationPreview')

const STAGED = {
  extracted_supplier_name: 'Pensionsbolaget AB',
  currency: 'SEK',
  subtotal: 21143.22,
  vat_amount: 0,
  total: 21143.22,
  items_preview: [{ account_number: '7410', description: 'Avtalspension', line_total: 21143.22, apply_slp: true }],
}
const SLP = {
  base: 21143.22,
  rate: 0.2426,
  amount: 5129.35,
  amount_currency: 'SEK',
  debit_account: '7533',
  credit_account: '2514',
  booked_on_accounts: ['7533', '2514'],
}

const text = (previewData: Record<string, unknown>, template: boolean) =>
  renderToStaticMarkup(
    createElement(OperationPreview, { op: { operation_type: 'create_supplier_invoice_from_inbox', preview_data: previewData }, template }),
  ).replace(/<[^>]+>/g, ' ')

describe('the särskild löneskatt a supplier invoice from the inbox books', () => {
  it('is stated in the review with its amount and accounts, in Swedish and English', () => {
    state.locale = 'sv'
    const sv = text({ ...STAGED, slp: SLP }, true)
    expect(sv).toContain('Särskild löneskatt')
    expect(sv).toMatch(/5\s129,35\s*kr, bokförs 7533 D \/ 2514 K utöver fakturabeloppet/)

    state.locale = 'en'
    const en = text({ ...STAGED, slp: SLP }, true)
    expect(en).toContain('Special payroll tax')
    expect(en).toContain('booked 7533 Dr / 2514 Cr on top of the invoice total')
  })

  it('is stated in the agent chat card, in kronor whatever the invoice currency', () => {
    state.locale = 'sv'
    const card = text({ ...STAGED, currency: 'USD', slp: SLP }, false)
    expect(card).toContain('Särskild löneskatt')
    expect(card).toMatch(/5\s129,35\s*kr/)
    expect(card).toMatch(/Bokförs på konto\s*7533, 2514/)
  })

  it('is stated in the agent chat card by its accounts when no exchange rate was found yet', () => {
    state.locale = 'sv'
    const card = text({ ...STAGED, currency: 'USD', slp: { ...SLP, base: null, amount: null } }, false)
    expect(card).toContain('Särskild löneskatt')
    expect(card).toMatch(/Bokförs på konto\s*7533, 2514/)
  })

  it('says the amount is set in kronor at approval when no exchange rate was found yet', () => {
    state.locale = 'sv'
    const sv = text({ ...STAGED, currency: 'USD', slp: { ...SLP, base: null, amount: null } }, true)
    expect(sv).toContain('Räknas i kronor när förslaget godkänns, bokförs 7533 D / 2514 K utöver fakturabeloppet')
  })

  it('is not mentioned when no line carries it', () => {
    state.locale = 'sv'
    expect(text(STAGED, true)).not.toContain('Särskild löneskatt')
  })
})
