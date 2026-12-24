import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { control, drawn, json, press, type, type Page } from '@/tests/drawn'
import { renderHook } from '@/tests/render-hook'

vi.mock('next-intl', () => {
  const t = (key: string) => key
  return { useTranslations: () => t, useLocale: () => 'sv' }
})
vi.mock('@/components/payments/BankHeldPaymentNotes', () => ({
  BankHeldPaymentNotes: () => null,
  useBankHeldPaymentWarnings: () => ({ warnings: [], failed: false, pending: false }),
}))

import { PaymentPreviewLinesCard } from '@/components/bookkeeping/PaymentPreviewLinesCard'
import InvoiceMatchDialog from '../InvoiceMatchDialog'
import { invoiceMatchBody } from '../invoice-match-body'

// 5 500 kr arrives for an invoice of 1 000 EUR booked at 11,00. Riksbanken has
// no rate for the day, so the person types the one on the bank statement.
const TRANSACTION = {
  id: 'row',
  date: '2026-12-01',
  amount: 5500,
  currency: 'SEK',
  potential_invoice: { id: 'invoice', invoice_number: '17', status: 'sent', currency: 'EUR', exchange_rate: 11, total: 1000, remaining_amount: 1000, customer: null },
}
const FX = { required: true, tx_currency: 'SEK', invoice_currency: 'EUR' }
const line = (account_number: string, debit_amount: number, credit_amount: number) => ({ account_number, debit_amount, credit_amount, description: '' })
const GUESS = [line('1930', 5500, 0), line('1510', 0, 5500)]
const AT_THE_RATE = (rate: number) => [line('1930', 5500, 0), line('1510', 0, rate)]
const CANDIDATE = { journal_entry_id: 'v', voucher_label: 'A7', amount: 5500, entry_date: '2026-12-01', description: null, reason: 'exact_amount_same_date' }

let asked: string[]
let refuse: number | null
let lose: boolean
let candidate: typeof CANDIDATE | null

beforeEach(() => {
  vi.useFakeTimers()
  asked = []
  refuse = null
  lose = false
  candidate = null
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.includes('duplicate-payment-check')) return json(200, { candidate })
    if (!url.includes('/match-invoice/preview')) return json(200, {})
    const rate = Number(new URL(url, 'https://app.test').searchParams.get('manual_exchange_rate'))
    asked.push(url)
    if (lose) throw new TypeError('Failed to fetch')
    if (rate && rate === refuse) return json(400, { error: { code: 'MATCH_AMOUNT_EXCEEDS_REMAINING', message: 'Beloppet är för stort' } })
    return json(200, {
      entry_type: 'clearing',
      accounting_method: 'accrual',
      lines: rate ? AT_THE_RATE(rate) : GUESS,
      fx_conversion: rate
        ? { ...FX, source: 'manual', rate, rate_date: '2026-12-01', paid_in_invoice_currency: 5500 / rate }
        : { ...FX, error: 'rate_unavailable' },
    })
  })
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

const FIELD = 'invoice-match-manual-rate'
async function opened() {
  const confirmed = vi.fn()
  const props = { open: true, onOpenChange: () => {}, transaction: TRANSACTION as never, isConfirming: false, onConfirm: confirmed, onLinkToExisting: () => {} }
  const page = await renderHook(() => InvoiceMatchDialog(props), undefined)
  const card = () => drawn(page.current).find((el) => el.type === PaymentPreviewLinesCard)!.props
  /** The rate is typed and left to rest. */
  const typed = async (value: string) => {
    await type(page as Page, FIELD, value)
    await page.act(async () => {
      await vi.advanceTimersByTimeAsync(1000)
    })
  }
  const blocked = (name: string) => control(page as Page, name).props.disabled as boolean
  return { page: page as Page, confirmed, card, typed, blocked }
}

describe('a customer match whose rate the person types', () => {
  it('shows no rows, and books nothing, before the rate is known', async () => {
    const { page, card, blocked } = await opened()
    expect(asked).toHaveLength(1)
    expect(card().lines).toBeNull()
    expect(card().canEdit).toBe(false)
    expect(blocked('confirm_match')).toBe(true)
    await page.unmount()
  })

  it('shows the rows the typed rate gives, and books with that rate', async () => {
    const { page, confirmed, card, typed, blocked } = await opened()
    await typed('11,5')
    expect(asked.at(-1)).toContain('manual_exchange_rate=11.5')
    expect(card().lines).toEqual(AT_THE_RATE(11.5))
    expect(blocked('confirm_match')).toBe(false)

    await press(page, 'confirm_match')
    expect(confirmed).toHaveBeenCalledExactlyOnceWith({ manual_exchange_rate: 11.5 })
    await page.unmount()
  })

  it('asks once the rate rests, and takes a corrected one', async () => {
    const { page, confirmed, card, typed, blocked } = await opened()
    await type(page, FIELD, '1')
    await type(page, FIELD, '11')
    await typed('11,2')
    expect(asked).toHaveLength(2)

    // Typed again: the rows on the page are the old rate's until the new one is answered.
    await type(page, FIELD, '11,5')
    expect(card().lines).toBeNull()
    expect(blocked('confirm_match')).toBe(true)
    await typed('11,5')
    await press(page, 'confirm_match')
    expect(confirmed).toHaveBeenCalledExactlyOnceWith({ manual_exchange_rate: 11.5 })
    await page.unmount()
  })

  it('books the new rate\'s rows when the rate is corrected with the rows open for editing', async () => {
    const { page, confirmed, card, typed } = await opened()
    await typed('11,5')
    await page.act(() => card().editor.toggleEditing())
    expect(card().editor.isEdited).toBe(true)

    await typed('11')
    expect(card().editor.isEdited).toBe(false)
    expect(card().lines).toEqual(AT_THE_RATE(11))
    await press(page, 'confirm_match')
    expect(confirmed).toHaveBeenCalledExactlyOnceWith({ manual_exchange_rate: 11 })
    await page.unmount()
  })

  it('says why a rate is refused, and books nothing with it', async () => {
    refuse = 1.15
    const { page, card, typed, blocked } = await opened()
    await typed('1,15')
    expect(blocked('confirm_match')).toBe(true)
    expect(card().lines).toBeNull()
    expect(drawn(card().children).map((el) => el.props.children).flat()).toContain('Beloppet är för stort')

    await typed('11,5')
    expect(blocked('confirm_match')).toBe(false)
    await page.unmount()
  })

  it('asks again for a rate whose answer was lost', async () => {
    const { page, card, typed, blocked } = await opened()
    lose = true
    await typed('11,5')
    expect(blocked('confirm_match')).toBe(true)
    const said = drawn(card().children)
    expect(said.map((el) => el.props.children).flat()).toContain('fx_manual_rate_failed')

    lose = false
    await page.act(async () => {
      said.find((el) => el.type === 'button')!.props.onClick()
    })
    await page.act(async () => {
      await vi.advanceTimersByTimeAsync(1000)
    })
    expect(card().lines).toEqual(AT_THE_RATE(11.5))
    expect(blocked('confirm_match')).toBe(false)
    await page.unmount()
  })

  it('books past the duplicate warning with the typed rate too', async () => {
    candidate = CANDIDATE
    const { page, confirmed, typed, blocked } = await opened()
    expect(blocked('create_new_anyway')).toBe(true)
    await typed('11,5')
    await press(page, 'create_new_anyway')
    expect(confirmed).toHaveBeenCalledExactlyOnceWith({ force: true, expected_journal_entry_id: 'v', manual_exchange_rate: 11.5 })
    await page.unmount()
  })
})

describe('what the page sends for a confirmed match', () => {
  const lines = [line('1930', 1, 0), line('1510', 0, 1)] as never

  it('a customer match carries the typed rate and every other choice', () => {
    const choices = {
      force: true,
      expected_journal_entry_id: 'v',
      lines,
      manual_exchange_rate: 11.5,
      overpayment_account: '2420',
      overpayment_amount: 12,
      fee_account: '6570',
      fee_amount: 3,
    }
    expect(invoiceMatchBody('customer', 'invoice', choices)).toEqual({ invoice_id: 'invoice', ...choices })
  })

  it('a supplier match carries what its route takes', () => {
    expect(
      invoiceMatchBody('supplier', 'invoice', { force: true, expected_journal_entry_id: 'v', lines, storno_existing: true, manual_exchange_rate: 11.5, overpayment_account: '2420', overpayment_amount: 12 }),
    ).toEqual({ supplier_invoice_id: 'invoice', force: true, expected_journal_entry_id: 'v', lines, storno_existing: true })
  })

  it('nothing chosen sends the invoice alone', () => {
    expect(invoiceMatchBody('customer', 'invoice')).toEqual({ invoice_id: 'invoice' })
    expect(invoiceMatchBody('supplier', 'invoice', {})).toEqual({ supplier_invoice_id: 'invoice' })
  })
})
