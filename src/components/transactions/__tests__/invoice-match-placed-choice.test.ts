import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { control, drawn, held, json, press, textOf, type Page } from '@/tests/drawn'
import { renderHook } from '@/tests/render-hook'

vi.mock('next-intl', () => {
  const t = (key: string) => key
  return { useTranslations: () => t, useLocale: () => 'sv' }
})
vi.mock('@/components/payments/BankHeldPaymentNotes', () => ({
  BankHeldPaymentNotes: () => null,
  useBankHeldPaymentWarnings: () => ({ warnings: [], failed: false, pending: false }),
}))

import InvoiceMatchDialog from '../InvoiceMatchDialog'

// The bank row looks booked already, so the dialog names the verifikat and
// offers "Skapa ny verifikation ändå" beside the ordinary confirm. The person
// also says where the difference goes, and the rows of that choice are asked of
// the server: until they are here, the dialog still holds the choice before.
const CANDIDATE = { journal_entry_id: 'v', voucher_label: 'A7', amount: 1005, entry_date: '2026-12-01', description: null, reason: 'exact_amount_same_date' }
const row = (amount: number) => ({
  id: 'row',
  date: '2026-12-01',
  amount,
  currency: 'SEK',
  potential_invoice: { id: 'invoice', invoice_number: '17', status: 'sent', currency: 'SEK', total: 1000, remaining_amount: 1000, customer: null },
})
const LINES = [
  { account_number: '1930', debit_amount: 1000, credit_amount: 0, description: '' },
  { account_number: '1510', debit_amount: 0, credit_amount: 1000, description: '' },
]

/** What the preview says of the choice in its address. */
let says: (asked: URLSearchParams) => Record<string, unknown>
/** Set: the previews get no answer. */
let lost: boolean
/** Set: the next preview is answered when the test wants it to be. */
let waiting: ReturnType<typeof held> | null

beforeEach(() => {
  lost = false
  waiting = null
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.includes('duplicate-payment-check')) return json(200, { candidate: CANDIDATE })
    if (!url.includes('/match-invoice/preview')) return json(200, {})
    if (lost) throw new TypeError('Failed to fetch')
    const answer = json(200, {
      entry_type: 'clearing',
      accounting_method: 'accrual',
      lines: LINES,
      fx_conversion: { required: false },
      ...says(new URL(url, 'https://app.test').searchParams),
    })
    if (!waiting) return answer
    const late = waiting
    waiting = null
    await late.answer
    return answer
  })
})

afterEach(() => vi.unstubAllGlobals())

async function opened(amount: number) {
  const confirmed = vi.fn()
  const props = { open: true, onOpenChange: () => {}, transaction: row(amount) as never, isConfirming: false, onConfirm: confirmed, onLinkToExisting: () => {} }
  const page = (await renderHook(() => InvoiceMatchDialog(props), undefined)) as Page
  const blocked = () => ['confirm_match', 'create_new_anyway'].map((name) => control(page, name).props.disabled as boolean)
  /** Presses a choice whose rows are not here yet; the returned call lets them arrive. */
  const pressed = async (choice: string) => {
    const late = (waiting = held())
    await press(page, choice)
    return () => page.act(async () => late.give(json(200, {})))
  }
  /** The rows as the dialog hands them to their card, and what it says there. */
  const rows = () => drawn(page.current).find((el) => el.props.editor)!.props
  return { page, confirmed, blocked, pressed, rows }
}

describe('a match that books past the duplicate warning', () => {
  it('waits for the rows of the account the excess was moved to', async () => {
    says = (asked) => ({ overpayment: { excess: 5, accounts: ['2420', '3740'], account: asked.get('overpayment_account') } })
    const { page, confirmed, blocked, pressed } = await opened(1005)
    // No account named: the server would refuse it.
    expect(blocked()).toEqual([true, true])
    await press(page, 'customer_overpayment_account_2420')
    expect(blocked()).toEqual([false, false])

    const arrive = await pressed('customer_overpayment_account_3740')
    expect(blocked()).toEqual([true, true])
    await arrive()
    expect(blocked()).toEqual([false, false])

    await press(page, 'create_new_anyway')
    expect(confirmed).toHaveBeenCalledExactlyOnceWith({
      force: true,
      expected_journal_entry_id: 'v',
      overpayment_account: '3740',
      overpayment_amount: 5,
    })
    await page.unmount()
  })

  it('waits for the rows of a fee that was just named', async () => {
    says = (asked) => ({ payment_fee: { fee: 30, account: asked.get('fee_account'), required: false } })
    const { page, confirmed, blocked, pressed } = await opened(970)
    // A partial payment is the choice until a fee is named.
    expect(blocked()).toEqual([false, false])

    const arrive = await pressed('payment_fee_option_fee')
    expect(blocked()).toEqual([true, true])
    await arrive()
    expect(blocked()).toEqual([false, false])

    await press(page, 'create_new_anyway')
    expect(confirmed).toHaveBeenCalledExactlyOnceWith({
      force: true,
      expected_journal_entry_id: 'v',
      fee_account: '6570',
      fee_amount: 30,
    })
    await page.unmount()
  })

  it('never books rows that were edited for the account before', async () => {
    says = (asked) => ({ overpayment: { excess: 5, accounts: ['2420', '3740'], account: asked.get('overpayment_account') } })
    const { page, confirmed, pressed, rows } = await opened(1005)
    await press(page, 'customer_overpayment_account_2420')
    await page.act(() => rows().editor.toggleEditing())
    expect(rows().editor.isEdited).toBe(true)

    const arrive = await pressed('customer_overpayment_account_3740')
    // The rows still here are the first account's: none to see, none to edit.
    expect([rows().editor.isEdited, rows().lines, rows().canEdit]).toEqual([false, null, false])
    await arrive()
    expect([rows().lines, rows().canEdit]).toEqual([LINES, true])

    await press(page, 'create_new_anyway')
    expect(confirmed.mock.lastCall![0]).not.toHaveProperty('lines')
    await page.unmount()
  })

  it('says that the rows did not come and asks for them again', async () => {
    // The fee account is the only choice there is.
    says = (asked) => ({ payment_fee: { fee: 30, account: asked.get('fee_account'), required: true } })
    const { page, blocked, rows } = await opened(970)
    expect(textOf(rows().children)).toBe('payment_fee_choose_first')

    lost = true
    await press(page, 'payment_fee_option_fee')
    expect(textOf(rows().children)).toBe('fx_manual_rate_failedretry')
    expect(blocked()).toEqual([true, true])

    lost = false
    await press(page, 'retry')
    expect(textOf(rows().children)).toBe('')
    expect(blocked()).toEqual([false, false])
    await page.unmount()
  })
})
