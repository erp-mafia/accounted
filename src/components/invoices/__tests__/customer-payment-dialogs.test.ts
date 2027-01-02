import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { drawn, json, press, redLines } from '@/tests/drawn'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { renderHook } from '@/tests/render-hook'

vi.mock('next-intl', () => {
  // The key stands for its text: the tests press by it.
  const t = (key: string) => key
  return { useTranslations: () => t }
})
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: () => {} }) }))
vi.mock('@/components/ui/use-toast', () => ({ useToast: () => ({ toast: () => {} }) }))
vi.mock('@/lib/reference-data/hooks', () => {
  const chart = { accounts: [], isLoading: false, error: null }
  const settings = { settings: { accounting_method: 'accrual', entity_type: 'aktiebolag' }, isLoading: false, error: null }
  const cash = { cashAccounts: [{ id: 'bank', ledger_account: '1930', is_primary: true }], isLoading: false }
  return { useAccounts: () => chart, useCompanySettings: () => settings, useCashAccounts: () => cash, usePaymentBankLedger: () => '1930' }
})
vi.mock('@/contexts/CompanyContext', () => {
  const context = { company: { id: 'company-1', entity_type: 'aktiebolag' } }
  return { useCompany: () => context }
})
vi.mock('@/lib/bookkeeping/bas-catalog-client', () => ({ loadBasCatalog: async () => [] }))
const db = vi.hoisted(() => ({ client: {} as unknown }))
vi.mock('@/lib/supabase/client', () => ({ createClient: () => db.client }))
vi.mock('@/lib/bookkeeping/ledger-carried-sek', async (original) => ({ ...(await original<object>()), carriedSekOf: async () => null }))
vi.mock('@/lib/invoices/credit-note-booked-ore', () => ({ readCreditNoteBookedOre: async () => 0 }))

import LinkVoucherPicker from '../LinkVoucherPicker'
import PaymentBookingDialog from '../PaymentBookingDialog'
import { RecordedPaymentDialog } from '../RecordedPaymentDialog'
import RefundCreditNoteDialog from '../RefundCreditNoteDialog'

const document = {
  id: 'inv-1', invoice_number: 'F-1', invoice_date: '2026-12-01', status: 'sent', currency: 'SEK', journal_entry_id: 'je-0',
  subtotal: 1000, vat_amount: 250, total: 1250, paid_amount: 0, remaining_amount: 1250, items: [], customer: { name: 'Kund AB' },
} as never
type Handlers = { onOpenChange: (open: boolean) => void; onSuccess: () => void; onAlreadyRecorded: () => void }

beforeEach(() => {
  // The watch a red line starts (lost-failure.ts) must not outlive its test.
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe.each([
  ['a payment on an invoice', 'confirm_and_book', 'booking_failed_title', (on: Handlers) => PaymentBookingDialog({ open: true, invoice: document, paymentOre: 0, ...on })],
  ['a refund of a kreditfaktura', 'confirm', 'failed_title', (on: Handlers) => RefundCreditNoteDialog({ open: true, creditNote: document, plan: { owed: 1250, settlesCredit: true }, ...on })],
])('%s', (_what, confirm, failedTitle, dialog) => {
  /** Books it; `answers` are the server's, in order. */
  async function send(...answers: Array<() => Promise<Response>>) {
    const sent: Record<string, unknown>[] = []
    vi.stubGlobal('fetch', async (_url: string, init?: RequestInit) => {
      if (init?.method !== 'POST') return json(200, { data: { series: 'A', next: 1 } })
      sent.push(JSON.parse(String(init.body)))
      return answers.shift()!()
    })
    const on = { onOpenChange: vi.fn(), onSuccess: vi.fn(), onAlreadyRecorded: vi.fn() }
    const page = await renderHook(() => dialog(on), undefined)
    await page.act(async () => {})
    await press(page, confirm)
    const question = () => drawn(page.current).find((el) => el.type === RecordedPaymentDialog)!.props
    return { page, sent, question, ...on }
  }
  const onFile = (journal_entry_id: string) => ({
    journal_entry_id, voucher: 'B7', payment_date: '2026-12-01', amount: 1250, currency: 'SEK', recorded_at: '2026-12-01T09:00:00Z', invoice_id: 'inv-1',
  })
  const recorded = (journal_entry_id: string) => async () => json(409, { error: { code: 'PAYMENT_ALREADY_RECORDED', details: onFile(journal_entry_id) } })

  it.each([
    ['no connection', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['a page from the platform', async () => new Response('<html>Gateway</html>', { status: 504 })],
  ])('%s is not said to be a refusal: it may be booked', async (_answer, answer) => {
    const { page, onSuccess } = await send(answer)
    expect(redLines(page)).toEqual(['no_answer'])
    expect(onSuccess).not.toHaveBeenCalled()
    await page.unmount()
  })

  it('a refusal is said as one', async () => {
    const { page } = await send(async () => json(400, { error: { code: 'VALIDATION_ERROR', message: 'nej' } }))
    expect(redLines(page)).toEqual([expect.stringContaining(`${failedTitle}: `)])
    await page.unmount()
  })

  it('asks about the one on file: the same books nothing more, and the page reads the document again', async () => {
    const { page, sent, question, onOpenChange, onSuccess, onAlreadyRecorded } = await send(recorded('je-1'))
    expect(question().payment).toEqual(onFile('je-1'))
    await page.act(() => question().onSame())
    expect(onOpenChange).toHaveBeenCalledWith(false)
    expect(onAlreadyRecorded).toHaveBeenCalledTimes(1)
    expect(onSuccess).not.toHaveBeenCalled()
    expect(sent).toHaveLength(1)
    await page.unmount()
  })

  it('another one is sent as it was, naming the one that was shown', async () => {
    const { page, sent, question, onSuccess } = await send(recorded('je-1'), async () => json(200, { data: {} }))
    await page.act(() => question().onAnother())
    expect(sent[1]).toEqual({ ...sent[0], expected_journal_entry_id: 'je-1' })
    expect(onSuccess).toHaveBeenCalledTimes(1)
    await page.unmount()
  })
})

it.each([
  ['an invoice of its own', {}, [['1930', 688, 0], ['1510', 0, 687.5], ['3740', 0, 0.5]]],
  ["a received självfaktura, the buyer's document", { is_self_billed: true, invoice_number: null, external_invoice_number: 'S-1' }, [['1930', 687.5, 0], ['1510', 0, 687.5]]],
])('%s of 687,50 is paid at what it asks for', async (_which, fields, rows) => {
  const invoice = { ...(document as object), ...fields, subtotal: 550, vat_amount: 137.5, total: 687.5, remaining_amount: 687.5 } as never
  const sent: { lines: { account_number: string; debit_amount: number; credit_amount: number }[] }[] = []
  vi.stubGlobal('fetch', async (_url: string, init?: RequestInit) => {
    if (init?.method === 'POST') sent.push(JSON.parse(String(init.body)))
    return json(200, { data: { series: 'A', next: 1 } })
  })
  const page = await renderHook(() => PaymentBookingDialog({ open: true, invoice, paymentOre: 0, onOpenChange: vi.fn(), onSuccess: vi.fn(), onAlreadyRecorded: vi.fn() }), undefined)
  await page.act(async () => {})
  await press(page, 'confirm_and_book')
  expect(sent[0]!.lines.map((line) => [line.account_number, line.debit_amount, line.credit_amount])).toEqual(rows)
  await page.unmount()
})

it('a payment linked to a booked verifikat tells the page what the sale booked first could not finish', async () => {
  vi.stubGlobal('fetch', async () => json(200, { data: { series: 'A', next: 1 } }))
  const onSuccess = vi.fn()
  const page = await renderHook(() => PaymentBookingDialog({ open: true, invoice: document, paymentOre: 0, onOpenChange: vi.fn(), onSuccess, onAlreadyRecorded: vi.fn() }), undefined)
  const warnings = [{ code: 'PDF_LINK_FAILED', message: 'PDF-filen saknas.' }]
  await page.act(() => drawn(page.current).find((el) => el.type === LinkVoucherPicker)!.props.onLinked(warnings))
  expect(onSuccess).toHaveBeenCalledExactlyOnceWith(warnings)
  await page.unmount()
})

describe('a part-paid invoice whose payments the page could not read', () => {
  // 1 000 asked for, and the first of 500 and 500 undone: the other one has the 0,25.
  const invoice = {
    ...(document as object), status: 'partially_paid', subtotal: 799.8, vat_amount: 199.95, total: 999.75, paid_amount: 499.75, remaining_amount: 500,
  } as never
  const last = { id: 'ip-2', invoice_id: 'inv-1', amount: 499.75, currency: 'SEK', journal_entry_id: 'je-2', invoice: { total: 999.75 } }
  const lines = [
    { account_number: '1930', debit_amount: 500, credit_amount: 0 },
    { account_number: '1510', debit_amount: 0, credit_amount: 499.75 },
    { account_number: '3740', debit_amount: 0, credit_amount: 0.25 },
  ]

  async function open(...reads: { data: unknown; error?: unknown }[]) {
    const mock = createQueuedMockSupabase()
    mock.enqueueMany(reads)
    db.client = mock.supabase
    const sent: { lines: { account_number: string; debit_amount: number; credit_amount: number }[] }[] = []
    vi.stubGlobal('fetch', async (_url: string, init?: RequestInit) => {
      if (init?.method === 'POST') sent.push(JSON.parse(String(init.body)))
      return json(200, { data: { series: 'A', next: 1 } })
    })
    const onOpenChange = vi.fn()
    const page = await renderHook(() => PaymentBookingDialog({ open: true, invoice, paymentOre: null, onOpenChange, onSuccess: vi.fn(), onAlreadyRecorded: vi.fn() }), undefined)
    await page.act(async () => {})
    return { page, sent, onOpenChange }
  }

  it('reads them again, and proposes what is left without the öre one of them has taken', async () => {
    const { page, sent } = await open({ data: [last] }, { data: [last] }, { data: [{ entry_id: 'je-2' }] }, { data: { status: 'posted', lines } })
    await press(page, 'confirm_and_book')
    expect(sent[0]!.lines.map((line) => [line.account_number, line.debit_amount, line.credit_amount])).toEqual([['1930', 500, 0], ['1510', 0, 500]])
    await page.unmount()
  })

  it('proposes nothing when they still cannot be read', async () => {
    const { page, sent, onOpenChange } = await open({ data: null, error: { message: 'timeout', code: '57014' } })
    expect(onOpenChange).toHaveBeenCalledWith(false)
    expect(sent).toEqual([])
    await page.unmount()
  })
})
