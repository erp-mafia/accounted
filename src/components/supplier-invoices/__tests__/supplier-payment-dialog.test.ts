import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { control, drawn, held, json, redLines, textOf, type, type Page } from '@/tests/drawn'
import { renderHook } from '@/tests/render-hook'

vi.mock('next-intl', () => {
  // The key stands for its text: the tests press by it.
  const t = (key: string) => key
  return { useTranslations: () => t, useLocale: () => 'sv' }
})
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: () => {} }) }))
vi.mock('@/lib/reference-data/hooks', () => {
  const chart = { accounts: [], isLoading: false }
  return { useAccounts: () => chart, usePaymentBankLedger: () => '1930' }
})
vi.mock('@/lib/hooks/use-bas-catalog', () => ({ useBasCatalog: () => ({ catalog: [] }) }))
vi.mock('@/components/payments/BankHeldPaymentNotes', () => ({
  BankHeldPaymentNotes: () => null,
  useBankHeldPaymentWarnings: () => ({ warnings: [], failed: false, pending: false }),
}))

import AccountCombobox from '@/components/bookkeeping/AccountCombobox'
import { PaymentPreviewLinesCard } from '@/components/bookkeeping/PaymentPreviewLinesCard'
import { RecordedPaymentDialog } from '@/components/invoices/RecordedPaymentDialog'
import { Dialog, DialogFooter } from '@/components/ui/dialog'
import { SupplierPaymentDialog } from '../SupplierPaymentDialog'

const ROWS = [
  { account_number: '2440', debit_amount: 1100, credit_amount: 0, line_description: 'Leverantörsskuld' },
  { account_number: '1930', debit_amount: 0, credit_amount: 1100, line_description: 'Bank' },
]
const card = (page: Page) => drawn(page.current).find((el) => el.type === PaymentPreviewLinesCard)!.props
const DUPLICATE = { error: { code: 'SI_PAID_LIKELY_DUPLICATE', details: { candidates: [{ id: 'row', date: '2026-12-01', amount: -1234, description: null, merchant_name: null }] } } }

/** Enters a payment the server holds as a likely duplicate, books it anyway, and answers what was sent both times. */
async function bookAnyway(enter: (page: Page) => Promise<void>) {
  const sent: Record<string, unknown>[] = []
  vi.stubGlobal('fetch', async (_url: string, init?: RequestInit) => {
    if (init?.method !== 'POST') return json(200, { entry_type: 'clearing', lines: ROWS, paid_sek: 1100 })
    sent.push(JSON.parse(String(init.body)))
    return sent.length === 1 ? json(409, DUPLICATE) : json(200, { status: 'paid' })
  })
  // The page holds `open`, as the invoice page does.
  let open = true
  const invoice = { id: 'invoice', currency: 'EUR', remaining_amount: 100 } as never
  const page = await renderHook(
    () => SupplierPaymentDialog({ invoice, open, onOpenChange: (next) => (open = next), defaultPaymentAccount: '1930', onPaid: () => {} }),
    undefined,
  )
  await enter(page)
  await page.act(() => control(page, 'register_payment').props.onClick())
  await page.render(undefined)
  expect(open).toBe(false)
  await page.act(() => control(page, 'create_voucher_anyway').props.onClick())
  await page.unmount()
  return sent
}

beforeEach(() => {
  // The watch a red line starts (lost-failure.ts) must not outlive its test.
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('books the SEK the person typed when a likely duplicate is booked anyway', async () => {
  const [refused, forced] = await bookAnyway((page) => type(page, 'payment-amount-sek', '1234'))
  expect(refused).toMatchObject({ amount: 100, payment_account: '1930', amount_sek: 1234 })
  expect(forced).toEqual({ ...refused, force: true })
})

it('books the rows the person edited when a likely duplicate is booked anyway', async () => {
  const [refused, forced] = await bookAnyway(async (page) => {
    await page.act(() => card(page).editor.toggleEditing())
    await page.act(() => card(page).editor.updateLine(1, { account_number: '1940' }))
  })
  expect(refused.lines).toMatchObject([{ account_number: '2440' }, { account_number: '1940', credit_amount: 1100 }])
  expect(forced).toEqual({ ...refused, force: true })
})

describe('a payment the invoice holds already', () => {
  const onFile = (journal_entry_id: string) => ({
    journal_entry_id, voucher: 'E7', payment_date: '2026-12-01', amount: 40, currency: 'EUR', recorded_at: '2026-12-01T09:00:00Z', invoice_id: 'invoice', remaining_amount: 60,
  })
  const recorded = (journal_entry_id: string) => json(409, { error: { code: 'PAYMENT_ALREADY_RECORDED', details: onFile(journal_entry_id) } })
  const question = (page: Page) => drawn(page.current).find((el) => el.type === RecordedPaymentDialog)!.props

  /** Sends a part payment of 40; `answers` are the server's, in order. */
  async function send(answers: Response[], onPaid = vi.fn()) {
    const sent: Record<string, unknown>[] = []
    vi.stubGlobal('fetch', async (_url: string, init?: RequestInit) => {
      if (init?.method !== 'POST') return json(200, { entry_type: 'clearing', lines: ROWS, paid_sek: 1100 })
      sent.push(JSON.parse(String(init.body)))
      return answers.shift()!
    })
    let open = true
    const invoice = { id: 'invoice', currency: 'EUR', remaining_amount: 100 } as never
    const page = await renderHook(
      () => SupplierPaymentDialog({ invoice, open, onOpenChange: (next) => (open = next), defaultPaymentAccount: '1930', onPaid }),
      undefined,
    )
    await type(page, 'payment-amount', '40')
    await page.act(() => control(page, 'register_payment').props.onClick())
    await page.render(undefined)
    return { page, sent, onPaid, isOpen: () => open }
  }

  it('asks about it in the dialog\'s place; the same payment books nothing more, and the page reads the invoice again', async () => {
    const { page, sent, onPaid, isOpen } = await send([recorded('je-1')])
    expect(isOpen()).toBe(false)
    expect(question(page).payment).toEqual(onFile('je-1'))
    expect(onPaid).not.toHaveBeenCalled()
    await page.act(() => question(page).onSame())
    expect(question(page).payment).toBeNull()
    expect(onPaid).toHaveBeenCalledTimes(1)
    expect(sent).toHaveLength(1)
    await page.unmount()
  })

  it('another one is sent as it was entered, naming the payment that was shown, and once more when a newer one is on it', async () => {
    const { page, sent, onPaid } = await send([recorded('je-1'), recorded('je-2'), json(200, { status: 'partially_paid' })])
    await page.act(() => question(page).onAnother())
    expect(question(page).payment).toEqual(onFile('je-2'))
    await page.act(() => question(page).onAnother())
    expect(question(page).payment).toBeNull()
    expect(onPaid).toHaveBeenCalledTimes(1)
    expect(sent[0]).toMatchObject({ amount: 40 })
    expect(sent.slice(1)).toEqual(['je-1', 'je-2'].map((expected_journal_entry_id) => ({ ...sent[0], expected_journal_entry_id })))
    await page.unmount()
  })

  it('both questions can come: each answer is kept for the next', async () => {
    const { page, sent } = await send([recorded('je-1'), json(409, DUPLICATE), json(200, { status: 'paid' })])
    await page.act(() => question(page).onAnother())
    expect(question(page).payment).toBeNull()
    await page.act(() => control(page, 'create_voucher_anyway').props.onClick())
    expect(sent[2]).toEqual({ ...sent[0], expected_journal_entry_id: 'je-1', force: true })
    await page.unmount()
  })
})

describe('while a payment is on its way', () => {
  const invoice = { id: 'invoice', currency: 'EUR', remaining_amount: 100 } as never
  /** The dialog with the payment sent; `given` answers it and the payments sent after it, in order. */
  async function pay(...given: Array<() => Promise<Response>>) {
    vi.stubGlobal('fetch', async (_url: string, init?: RequestInit) =>
      init?.method === 'POST' ? given.shift()!() : json(200, { entry_type: 'clearing', lines: ROWS, paid_sek: 1100 }),
    )
    const page = await renderHook(
      () => SupplierPaymentDialog({ invoice, open: true, onOpenChange: () => {}, defaultPaymentAccount: '1930', onPaid: () => {} }),
      undefined,
    )
    await page.act(() => void control(page, 'register_payment').props.onClick())
    return page
  }
  /** The payment dialog, and the warning that opens over it. */
  const dialog = (page: Page, n: number): Page => ({ ...page, current: drawn(page.current).filter((el) => el.type === Dialog)[n] })
  /** The buttons in the dialog's footer, where components/ui/dialog.tsx looks for one that runs. */
  const footer = (page: Page) => {
    const marked = drawn(page.current).filter((el) => 'data-dialog-footer' in el.props || el.type === DialogFooter)
    return drawn(marked).filter((el) => el.props.onClick).map((el) => [textOf(el), el.props.disabled])
  }

  it('nothing in the dialog can be changed or left, so what is booked is what it shows', async () => {
    const { answer, give } = held()
    const page = await pay(() => answer)
    const locked = () => [
      ...['payment-date', 'payment-amount', 'payment-amount-sek'].map((field) => control(page, field, 0, 'onChange').props.disabled),
      ...[AccountCombobox, PaymentPreviewLinesCard].map((what) => drawn(page.current).find((el) => el.type === what)!.props.disabled),
      ...['tab_new_payment', 'tab_existing_voucher'].map((tab) => drawn(page.current).find((el) => el.props.value && textOf(el) === tab)!.props.disabled),
    ]
    expect(locked()).toEqual(Array(7).fill(true))
    expect(footer(dialog(page, 0))).toEqual([['cancel', true], ['processing', true]])
    await page.act(() => give(json(409, {})))
    expect(locked()).toEqual(Array(7).fill(false))
    expect(footer(dialog(page, 0))).toEqual([['cancel', false], ['register_payment', false]])
    expect(redLines(dialog(page, 0))).toEqual([expect.stringContaining('payment_failed_title: ')])
    await page.unmount()
  })

  it('the rows being edited stand still too', async () => {
    const editor = { isEditing: true, isEdited: true, lines: [], validation: { isValid: true, isBalanced: true, accountInvalid: false, totalDebit: 0, totalCredit: 0, diff: 0 } }
    const page = await renderHook(() => PaymentPreviewLinesCard({ editor: editor as never, lines: null, canEdit: true, disabled: true }), undefined)
    const rows = drawn(page.current).find((el) => 'data-kontering-lines' in el.props)!
    expect([rows.type, rows.props.disabled]).toEqual(['fieldset', true])
    await page.unmount()
  })

  it('the warning stays until the payment booked past it has its answer, which is said in it', async () => {
    const { answer, give } = held()
    const page = await pay(async () => json(409, DUPLICATE), () => answer)
    await page.act(() => void control(page, 'create_voucher_anyway').props.onClick())
    expect(footer(dialog(page, 1))).toEqual([['cancel', true], ['processing', true]])
    await page.act(() => give(json(409, {})))
    expect(footer(dialog(page, 1))).toEqual([['cancel', false], ['create_voucher_anyway', false]])
    expect(redLines(dialog(page, 1))).toEqual([expect.stringContaining('payment_failed_title: ')])
    await page.unmount()
  })

  it.each([
    ['no connection', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['a page from the platform', async () => new Response('<html>Gateway</html>', { status: 504 })],
  ])('%s is not said to be a refusal: the payment may be booked', async (_what, answer) => {
    const page = await pay(answer)
    expect(redLines(dialog(page, 0))).toEqual(['payment_no_answer'])
    await page.unmount()
  })
})
