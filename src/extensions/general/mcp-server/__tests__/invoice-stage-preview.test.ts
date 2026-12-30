/**
 * What the customer-invoice staging tools show before approval (agent
 * feedback seq 851670, 876823, 929266).
 *
 * gnubok_mark_invoice_as_paid used to say "booked (15xx → 19xx)" whatever the
 * company's method, so an agent on kontantmetoden read it as a receivable
 * clearing it did not have and booked the payment by hand. The preview now
 * carries the lines the executor posts. gnubok_mark_invoice_as_sent and
 * gnubok_send_invoice titled a draft "null <kund>": a draft has no number
 * until approval. They now name it by customer and amount, the number it
 * will most likely get, and whether approval posts a verifikat.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

// Whether a credit note is active: mocked so it takes no slot in the Supabase
// mock; the read is pinned by lib/invoices/__tests__/active-credit-note.test.ts.
const { mockHasActiveCreditNote } = vi.hoisted(() => ({ mockHasActiveCreditNote: vi.fn(async (..._args: unknown[]) => false) }))
vi.mock('@/lib/invoices/active-credit-note', () => ({ invoiceCreditedInFull: mockHasActiveCreditNote }))
import { createTableMockSupabase } from '@/tests/helpers'
import { formatAmount } from '@/lib/utils'

vi.mock('@/lib/invoices/duplicate-payment-candidates', () => ({
  findDuplicatePaymentCandidatesForInvoice: vi.fn(async () => []),
}))
vi.mock('@/lib/email/service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/email/service')>()),
  getEmailService: () => ({ isConfigured: () => true }),
}))

// Whose invoice it is has its own test (lib/invoices/__tests__/paid-as-printed.test.ts):
// here it went out from Accounted, unless a test says otherwise.
vi.mock('@/lib/invoices/paid-as-printed', () => ({ isPaidAsPrinted: vi.fn(async () => true) }))

import { isPaidAsPrinted } from '@/lib/invoices/paid-as-printed'
import { tools } from '../server'

const markPaid = tools.find((t) => t.name === 'gnubok_mark_invoice_as_paid')!
const markSent = tools.find((t) => t.name === 'gnubok_mark_invoice_as_sent')!
const sendInvoice = tools.find((t) => t.name === 'gnubok_send_invoice')!

const INVOICE_ID = '33333333-3333-4333-8333-333333333333'

function sentInvoice(overrides: Record<string, unknown> = {}) {
  return {
    id: INVOICE_ID,
    invoice_number: 'F-1001',
    status: 'sent',
    document_type: 'invoice',
    credited_invoice_id: null,
    journal_entry_id: null,
    payment_cash_account_id: null,
    total: 12500,
    total_sek: 12500,
    subtotal: 10000,
    subtotal_sek: 10000,
    vat_amount: 2500,
    vat_amount_sek: 2500,
    currency: 'SEK',
    exchange_rate: null,
    vat_treatment: 'standard_25',
    paid_amount: 0,
    remaining_amount: 12500,
    customer: { name: 'Testkund AB', email: 'ekonomi@example.com', address_line1: 'Storgatan 1', postal_code: '111 22', city: 'Stockholm', country: 'SE' },
    ...overrides,
  }
}

// A faktura names its seller (ML 17 kap 24 § p.5, crm#2080) and where to pay.
const SELLER = { company_name: 'Test AB', address_line1: 'Testgatan 1', postal_code: '111 22', city: 'Stockholm', bankgiro: '991-2346' }

const ITEM = {
  id: 'item-1',
  invoice_id: INVOICE_ID,
  sort_order: 0,
  line_type: 'product',
  description: 'Konsulttjänst',
  quantity: 1,
  unit: 'st',
  unit_price: 10000,
  line_total: 10000,
  vat_rate: 25,
  vat_amount: 2500,
  revenue_account: null,
}

function setup(settings: Record<string, unknown>, invoice: Record<string, unknown>, items: unknown[] = [ITEM]) {
  const mock = createTableMockSupabase({
    invoices: { data: invoice },
    invoice_items: { data: items },
    company_settings: {
      data: { entity_type: 'enskild_firma', bookkeeping_locked_through: null, ...SELLER, ...settings },
    },
    fiscal_periods: { data: { id: 'fp-1', is_closed: false, locked_at: null } },
    pending_operations: { data: { id: 'op-1' } },
    'rpc:peek_next_invoice_number': { data: 'F-1042' },
  })
  return mock
}

function stagedInsert(findCall: (t: string, m: string) => unknown[] | undefined) {
  const args = findCall('pending_operations', 'insert')
  expect(args).toBeDefined()
  return args![0] as { title: string; params: Record<string, unknown>; preview_data: Record<string, unknown> }
}

type PreviewLine = { account_number: string; debit_amount: number; credit_amount: number }

beforeEach(() => {
  vi.clearAllMocks()
})

describe('gnubok_mark_invoice_as_paid: the preview shows the entry the method books', () => {
  // #1717: a partially_paid invoice is payable on every door, as on the
  // dashboard; the remaining amount clears 1510.
  it('stages a partially_paid invoice for its remaining amount', async () => {
    const { supabase, findCall } = setup(
      { accounting_method: 'accrual' },
      sentInvoice({ status: 'partially_paid', journal_entry_id: 'je-issue', paid_amount: 5000, remaining_amount: 7500 }),
    )

    const result = (await markPaid.execute(
      { invoice_id: INVOICE_ID, payment_date: '2026-09-15' },
      'company-1', 'user-1', supabase as never, { type: 'api_key' } as never,
    )) as { staged: boolean; preview: Record<string, unknown> }

    expect(result.staged).toBe(true)
    const entry = result.preview.journal_entry_preview as { lines: PreviewLine[] }
    const byAccount = Object.fromEntries(entry.lines.map((l) => [l.account_number, l]))
    expect(byAccount['1510']).toMatchObject({ debit_amount: 0, credit_amount: 7500 })
    expect(stagedInsert(findCall)).toBeDefined()
  })

  it.each(['paid', 'credited', 'draft'])('refuses a %s invoice at staging', async (status) => {
    const { supabase } = setup({ accounting_method: 'accrual' }, sentInvoice({ status }))
    await expect(
      markPaid.execute(
        { invoice_id: INVOICE_ID, payment_date: '2026-09-15' },
        'company-1', 'user-1', supabase as never, { type: 'api_key' } as never,
      ),
    ).rejects.toMatchObject({ code: 'INVOICE_PAID_NOT_PAYABLE' })
  })

  it('refuses at staging what approval would refuse: a credit note draft, a följesedel, a date ahead of today', async () => {
    const stage = (invoice: Record<string, unknown>, paymentDate = '2026-09-15') =>
      markPaid.execute(
        { invoice_id: INVOICE_ID, payment_date: paymentDate },
        'company-1', 'user-1', setup({ accounting_method: 'accrual' }, invoice).supabase as never, { type: 'api_key' } as never,
      )

    mockHasActiveCreditNote.mockResolvedValueOnce(true)
    await expect(stage(sentInvoice())).rejects.toMatchObject({ code: 'INVOICE_PAID_NOT_PAYABLE' })
    await expect(stage(sentInvoice({ document_type: 'delivery_note' }))).rejects.toMatchObject({ code: 'INVOICE_PAID_NOT_PAYABLE' })
    await expect(stage(sentInvoice(), '2099-01-01')).rejects.toMatchObject({ code: 'PAYMENT_DATE_IN_FUTURE' })
  })

  it('kontantmetoden, unbooked SEK invoice: bank debit, revenue and output VAT credit, no 1510', async () => {
    const { supabase, findCall } = setup({ accounting_method: 'cash' }, sentInvoice())

    const result = (await markPaid.execute(
      { invoice_id: INVOICE_ID, payment_date: '2026-09-15' },
      'company-1', 'user-1', supabase as never, { type: 'api_key' } as never,
    )) as { preview: Record<string, unknown>; next?: { description: string } }

    const preview = result.preview
    expect(preview.accounting_method).toBe('cash')
    expect(preview.source_type).toBe('invoice_cash_payment')
    const entry = preview.journal_entry_preview as { lines: PreviewLine[]; total_debit: number; total_credit: number }
    const byAccount = Object.fromEntries(entry.lines.map((l) => [l.account_number, l]))
    expect(byAccount['1930']).toMatchObject({ debit_amount: 12500, credit_amount: 0 })
    expect(byAccount['3001']).toMatchObject({ debit_amount: 0, credit_amount: 10000 })
    expect(byAccount['2611']).toMatchObject({ debit_amount: 0, credit_amount: 2500 })
    expect(byAccount['1510']).toBeUndefined()
    expect(entry.total_debit).toBe(12500)
    expect(entry.total_credit).toBe(12500)

    expect(result.next?.description).toContain('kontantmetoden')
    expect(result.next?.description).not.toContain('15xx')
    // The persisted approval card carries the same lines.
    expect(stagedInsert(findCall).preview_data.journal_entry_preview).toEqual(entry)
  })

  it('a foreign invoice previews what 1510 carries, as approval clears it', async () => {
    // 141.36 + 35.34 EUR at 11.123 registered 1965.44; the header at the rate says 1965.43.
    const { supabase, setTable } = setup(
      { accounting_method: 'accrual' },
      sentInvoice({
        journal_entry_id: 'je-issue',
        currency: 'EUR',
        exchange_rate: 11.123,
        total: 176.7,
        total_sek: 1965.43,
        remaining_amount: 176.7,
      }),
    )
    setTable('rpc:document_carried_sek', { data: { ok: true, sek: 1965.44 } })

    const result = (await markPaid.execute(
      { invoice_id: INVOICE_ID, payment_date: '2026-09-15' },
      'company-1', 'user-1', supabase as never, { type: 'api_key' } as never,
    )) as { preview: { journal_entry_preview: { lines: PreviewLine[] } } }

    const byAccount = Object.fromEntries(result.preview.journal_entry_preview.lines.map((l) => [l.account_number, l]))
    expect(byAccount['1510']).toMatchObject({ credit_amount: 1965.44 })
    expect(byAccount['1930']).toMatchObject({ debit_amount: 1965.44 })
  })

  it('faktureringsmetoden: the payment clears 1510', async () => {
    const { supabase } = setup({ accounting_method: 'accrual' }, sentInvoice({ journal_entry_id: 'je-issue' }))

    const result = (await markPaid.execute(
      { invoice_id: INVOICE_ID, payment_date: '2026-09-15' },
      'company-1', 'user-1', supabase as never, { type: 'api_key' } as never,
    )) as { preview: Record<string, unknown>; next?: { description: string } }

    expect(result.preview.accounting_method).toBe('accrual')
    expect(result.preview.source_type).toBe('invoice_paid')
    const entry = result.preview.journal_entry_preview as { lines: PreviewLine[] }
    expect(entry.lines).toEqual([
      expect.objectContaining({ account_number: '1930', debit_amount: 12500, credit_amount: 0 }),
      expect.objectContaining({ account_number: '1510', debit_amount: 0, credit_amount: 12500 }),
    ])
    expect(result.next?.description).toContain('1510')
  })

  it('kontantmetoden, invoice already booked at issue: clears 1510 like the executor', async () => {
    const { supabase, findCalls } = setup({ accounting_method: 'cash' }, sentInvoice({ journal_entry_id: 'je-issue' }))

    const result = (await markPaid.execute(
      { invoice_id: INVOICE_ID, payment_date: '2026-09-15' },
      'company-1', 'user-1', supabase as never, { type: 'api_key' } as never,
    )) as { preview: Record<string, unknown> }

    expect(result.preview.accounting_method).toBe('accrual')
    const entry = result.preview.journal_entry_preview as { lines: PreviewLine[] }
    expect(entry.lines.map((l) => l.account_number)).toEqual(['1930', '1510'])
    // The 1510 clearing needs no invoice rows.
    expect(findCalls('invoice_items', 'select')).toHaveLength(0)
  })
})

/**
 * An agent's payment landed in a series the approver did not
 * expect, which showed only once it was posted. The preview names the series
 * the engine numbers the payment in: the company's per-type setting, read
 * through resolveDefaultSeriesForSource, as createDraftEntry does.
 */
describe('gnubok_mark_invoice_as_paid: the preview names the verifikationsserie', () => {
  const SERIES = { default_voucher_series_per_source_type: { invoice_paid: 'C', invoice_cash_payment: 'K' } }
  const stagePaid = async (mock: ReturnType<typeof setup>) =>
    (await markPaid.execute(
      { invoice_id: INVOICE_ID, payment_date: '2026-09-15' },
      'company-1', 'user-1', mock.supabase as never, { type: 'api_key' } as never,
    )) as { preview: Record<string, unknown>; next?: { description: string } }

  it('faktureringsmetoden: the series the company gives a payment, to the agent and on the approval card', async () => {
    const mock = setup({ accounting_method: 'accrual', ...SERIES }, sentInvoice({ journal_entry_id: 'je-issue' }))
    const result = await stagePaid(mock)

    expect(result.preview.journal_entry_preview).toMatchObject({ voucher_series: 'C' })
    expect(result.next?.description).toContain('as a verifikat in series C')
    expect(stagedInsert(mock.findCall).preview_data.journal_entry_preview).toMatchObject({ voucher_series: 'C' })
  })

  it('kontantmetoden: the series of a cash payment, its own source type', async () => {
    const result = await stagePaid(setup({ accounting_method: 'cash', ...SERIES }, sentInvoice()))
    expect(result.preview.source_type).toBe('invoice_cash_payment')
    expect(result.preview.journal_entry_preview).toMatchObject({ voucher_series: 'K' })
    expect(result.next?.description).toContain('series K')
  })

  it('a company without a per-type setting: A, as the engine falls back', async () => {
    const result = await stagePaid(
      setup({ accounting_method: 'accrual', default_voucher_series_per_source_type: null }, sentInvoice({ journal_entry_id: 'je-issue' })),
    )
    expect(result.preview.journal_entry_preview).toMatchObject({ voucher_series: 'A' })
  })

  it('stops staging when the accounting method cannot be read, never previewing the accrual entry by default', async () => {
    const mock = setup({ accounting_method: 'cash' }, sentInvoice({ journal_entry_id: null }))
    mock.setTable('company_settings', (chain) =>
      chain.some((c) => c.method === 'select' && c.args[0] === 'accounting_method, entity_type')
        ? { data: null, error: { message: 'canceling statement due to statement timeout', code: '57014' } }
        : { data: { entity_type: 'enskild_firma', accounting_method: 'cash', ...SELLER } },
    )
    await expect(stagePaid(mock)).rejects.toMatchObject({ code: '57014' })
    expect(mock.findCall('pending_operations', 'insert')).toBeUndefined()
  })

  it('states no series when the setting cannot be read', async () => {
    const mock = setup({ accounting_method: 'accrual' }, sentInvoice({ journal_entry_id: 'je-issue' }))
    mock.setTable('company_settings', (chain) =>
      chain.some((c) => c.method === 'select' && String(c.args[0]).includes('default_voucher_series_per_source_type'))
        ? { data: null, error: { message: 'read failed' } }
        : { data: { entity_type: 'enskild_firma', accounting_method: 'accrual', ...SELLER } },
    )
    const result = await stagePaid(mock)

    expect(result.preview.journal_entry_preview).not.toHaveProperty('voucher_series')
    expect(result.next?.description).not.toContain('series')
  })
})

describe('gnubok_mark_invoice_as_paid: the preview follows the executor, not a proposal', () => {
  async function stage(settings: Record<string, unknown>, invoice: Record<string, unknown>, items?: unknown[]) {
    const mock = setup(settings, invoice)
    if (items) mock.setTable('invoice_items', { data: items })
    const result = (await markPaid.execute(
      { invoice_id: INVOICE_ID, payment_date: '2026-09-15' },
      'company-1', 'user-1', mock.supabase as never, { type: 'api_key' } as never,
    )) as { preview: Record<string, unknown>; next?: { description: string } }
    return { result, lines: (result.preview.journal_entry_preview as { lines: PreviewLine[] }).lines }
  }

  it('an öre remainder is booked bank against 1510, as the executor does, never a 3740 write-off', async () => {
    const { lines } = await stage(
      { accounting_method: 'accrual' },
      sentInvoice({ journal_entry_id: 'je-issue', paid_amount: 12499.6, remaining_amount: 0.4 }),
    )
    expect(lines).toEqual([
      expect.objectContaining({ account_number: '1930', debit_amount: 0.4, credit_amount: 0 }),
      expect.objectContaining({ account_number: '1510', debit_amount: 0, credit_amount: 0.4 }),
    ])
  })

  it('a reverse-charge cash entry names only the accounts it touches (no 26xx)', async () => {
    const { result, lines } = await stage(
      { accounting_method: 'cash' },
      sentInvoice({ vat_treatment: 'reverse_charge', vat_amount: 0, vat_amount_sek: 0, total: 10000, total_sek: 10000, remaining_amount: 10000 }),
      [{ ...ITEM, vat_rate: 0, vat_amount: 0 }],
    )
    expect(lines.map((l) => l.account_number)).toEqual(['1930', '3308'])
    expect(result.next?.description).toContain('debit 1930 / credit 3308')
    expect(result.next?.description).not.toMatch(/26\d\d/)
  })

  it("a kontantmetod ROT cash entry books the customer's share only: Skatteverket's share waits for the payout", async () => {
    const { result, lines } = await stage(
      { accounting_method: 'cash' },
      sentInvoice({ deduction_total: 3750, remaining_amount: 8750 }),
      [{ ...ITEM, deduction_type: 'rot', deduction_amount: 3750 }],
    )
    expect(lines.map((l) => l.account_number)).not.toContain('1513')
    expect(lines.find((l) => l.account_number === '1930')?.debit_amount).toBe(8750)
    expect(result.next?.description).toMatch(/debit 1930 \/ credit/)
  })
})

describe('gnubok_mark_invoice_as_sent / gnubok_send_invoice: a draft without a number', () => {
  const draft = () => sentInvoice({ status: 'draft', invoice_number: null, total: 4321.5 })

  it('titles the draft by customer and amount, never "null", with the expected number', async () => {
    const { supabase, findCall } = setup({ accounting_method: 'accrual', defer_invoice_booking: false }, draft())

    const result = (await markSent.execute(
      { invoice_id: INVOICE_ID }, 'company-1', 'user-1', supabase as never, { type: 'api_key' } as never,
    )) as { preview: Record<string, unknown> }

    const { title } = stagedInsert(findCall)
    expect(title).not.toContain('null')
    expect(title).toBe(`Markera skickad: Testkund AB, ${formatAmount(4321.5)} SEK (förväntat nr F-1042)`)
    expect(result.preview.will_post_journal_entry).toBe(true)
    expect(result.preview.expected_invoice_number).toBe('F-1042')
    expect(result.preview.expected_invoice_number_note).toContain('not reserved')
    expect(findCall('rpc:peek_next_invoice_number', 'rpc')?.[0]).toEqual({
      p_company_id: 'company-1',
      p_document_type: 'invoice',
    })
  })

  it('deferred booking: approval posts no verifikat', async () => {
    const { supabase } = setup({ accounting_method: 'accrual', defer_invoice_booking: true }, draft())

    const result = (await markSent.execute(
      { invoice_id: INVOICE_ID }, 'company-1', 'user-1', supabase as never, { type: 'api_key' } as never,
    )) as { preview: Record<string, unknown> }

    expect(result.preview.will_post_journal_entry).toBe(false)
  })

  it('kontantmetoden: approval posts no verifikat (booked at payment)', async () => {
    const { supabase } = setup({ accounting_method: 'cash' }, draft())

    const result = (await markSent.execute(
      { invoice_id: INVOICE_ID }, 'company-1', 'user-1', supabase as never, { type: 'api_key' } as never,
    )) as { preview: Record<string, unknown> }

    expect(result.preview.will_post_journal_entry).toBe(false)
  })

  it('kontantmetoden, an EU sale: approval posts its verifikat, reported for the invoice period (ML 7 kap. 29-30 §§)', async () => {
    const { supabase } = setup(
      { accounting_method: 'cash' },
      sentInvoice({ status: 'draft', invoice_number: null, total: 4321.5, vat_treatment: 'reverse_charge' }),
    )

    const result = (await markSent.execute(
      { invoice_id: INVOICE_ID }, 'company-1', 'user-1', supabase as never, { type: 'api_key' } as never,
    )) as { preview: Record<string, unknown> }

    expect(result.preview.will_post_journal_entry).toBe(true)
  })

  it('leaves the number out of the title when it cannot be peeked', async () => {
    const { supabase, setTable, findCall } = setup({ accounting_method: 'accrual' }, draft())
    setTable('rpc:peek_next_invoice_number', { data: null, error: { message: 'boom' } })

    const result = (await markSent.execute(
      { invoice_id: INVOICE_ID }, 'company-1', 'user-1', supabase as never, { type: 'api_key' } as never,
    )) as { preview: Record<string, unknown> }

    expect(stagedInsert(findCall).title).toBe(`Markera skickad: Testkund AB, ${formatAmount(4321.5)} SEK`)
    expect(result.preview.expected_invoice_number).toBeNull()
  })

  it('keeps the number in the title once the draft has one', async () => {
    const { supabase, findCall } = setup({ accounting_method: 'accrual' }, sentInvoice({ status: 'draft', invoice_number: 'F-007' }))

    await markSent.execute(
      { invoice_id: INVOICE_ID }, 'company-1', 'user-1', supabase as never, { type: 'api_key' } as never,
    )

    expect(stagedInsert(findCall).title).toBe('Markera skickad: F-007 Testkund AB')
    expect(findCall('rpc:peek_next_invoice_number', 'rpc')).toBeUndefined()
  })

  it('send_invoice titles the draft the same way', async () => {
    const { supabase, findCall } = setup({ accounting_method: 'accrual', defer_invoice_booking: false }, draft())

    const result = (await sendInvoice.execute(
      { invoice_id: INVOICE_ID }, 'company-1', 'user-1', supabase as never, { type: 'api_key' } as never,
    )) as { preview: Record<string, unknown> }

    const { title } = stagedInsert(findCall)
    expect(title).not.toContain('null')
    expect(title).toBe(`Skicka: Testkund AB, ${formatAmount(4321.5)} SEK (förväntat nr F-1042) till ekonomi@example.com`)
    expect(result.preview.will_post_journal_entry).toBe(true)
  })
})

// crm#1281: the kontantfaktura over MCP. paid_at_issue_account stages the
// dashboard's "issued already paid": one cash verifikat on the invoice date in
// either method, refused at staging by the rule the approval applies.
describe('gnubok_mark_invoice_as_sent with paid_at_issue_account (crm#1281)', () => {
  const draft = (overrides: Record<string, unknown> = {}) =>
    sentInvoice({ status: 'draft', invoice_number: null, invoice_date: '2026-10-17', ...overrides })

  it.each(['accrual', 'cash'])('%s: stages the paid issue with the cash verifikat it books, no 1510', async (method) => {
    const { supabase, findCall } = setup({ accounting_method: method, defer_invoice_booking: false }, draft())

    const result = (await markSent.execute(
      { invoice_id: INVOICE_ID, paid_at_issue_account: '1930' },
      'company-1', 'user-1', supabase as never, { type: 'api_key' } as never,
    )) as { staged: boolean; preview: Record<string, unknown>; next?: { description: string; tool?: string } }

    expect(result.staged).toBe(true)
    const staged = stagedInsert(findCall) as { title: string; params: Record<string, unknown>; preview_data: Record<string, unknown> }
    expect(staged.title).toBe(`Utfärda betald (1930): Testkund AB, ${formatAmount(12500)} SEK (förväntat nr F-1042)`)
    expect(staged.params).toEqual({ invoice_id: INVOICE_ID, paid_at_issue: { account_number: '1930' } })

    expect(result.preview).toMatchObject({
      will_post_journal_entry: true,
      will_be_fully_paid: true,
      voucher_date: '2026-10-17',
      paid_at_issue_account: '1930',
    })
    const entry = result.preview.journal_entry_preview as { lines: PreviewLine[]; total_debit: number; total_credit: number }
    const byAccount = Object.fromEntries(entry.lines.map((l) => [l.account_number, l]))
    expect(byAccount['1930']).toMatchObject({ debit_amount: 12500, credit_amount: 0 })
    expect(byAccount['2611']).toMatchObject({ debit_amount: 0, credit_amount: 2500 })
    expect(byAccount['1510']).toBeUndefined()
    expect(entry.total_debit).toBe(entry.total_credit)
    expect(result.next?.description).toContain('already paid')
    expect(result.next?.tool).toBe('gnubok_get_ar_ledger')
    // The verifikat's date is checked against the period, as for mark paid.
    expect(result.preview.period_status).toBeDefined()
  })

  it.each(['19', 'abcd'])('refuses %s, no account number, before anything is read', async (account) => {
    const { supabase, findCall } = setup({ accounting_method: 'accrual' }, draft())

    await expect(
      markSent.execute(
        { invoice_id: INVOICE_ID, paid_at_issue_account: account },
        'company-1', 'user-1', supabase as never, { type: 'api_key' } as never,
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
    expect(findCall('invoices', 'select')).toBeUndefined()
    expect(findCall('pending_operations', 'insert')).toBeUndefined()
  })

  // crm#2324: 19xx, 1686, or an account a webshop store books a payment
  // method to; refused at staging by the rule the approval applies.
  it.each(['1510', '3001', '1518'])('refuses %s, outside the rule, before the invoice is read', async (account) => {
    const { supabase, setTable, findCall } = setup({ accounting_method: 'accrual' }, draft())
    setTable('webshop_store_settings', { data: [{ payment_method_account_map: { klarna: { mode: 'book', account: '1517' } } }] })

    const error = (await markSent
      .execute(
        { invoice_id: INVOICE_ID, paid_at_issue_account: account },
        'company-1', 'user-1', supabase as never, { type: 'api_key' } as never,
      )
      .catch((err: unknown) => err)) as { code?: string; message?: string } | undefined

    expect(error).toMatchObject({ code: 'INVOICE_PAID_AT_ISSUE_ACCOUNT_NOT_ALLOWED' })
    expect(error?.message).toContain('1517')
    expect(findCall('invoices', 'select')).toBeUndefined()
    expect(findCall('pending_operations', 'insert')).toBeUndefined()
  })

  it('leaves the entry preview out when the accounting method cannot be read, never previewing another method', async () => {
    const { supabase, setTable } = setup({ accounting_method: 'cash', defer_invoice_booking: false }, draft())
    // The form is still known from the companies row, so only the method is missing.
    setTable('companies', { data: { entity_type: 'enskild_firma' } })
    setTable('company_settings', (chain) =>
      chain.some((c) => c.method === 'select' && c.args[0] === 'entity_type, accounting_method')
        ? { data: null, error: { message: 'canceling statement due to statement timeout', code: '57014' } }
        : { data: { entity_type: 'enskild_firma', accounting_method: 'cash', defer_invoice_booking: false, bookkeeping_locked_through: null, ...SELLER } },
    )

    const result = (await markSent.execute(
      { invoice_id: INVOICE_ID, paid_at_issue_account: '1930' },
      'company-1', 'user-1', supabase as never, { type: 'api_key' } as never,
    )) as { preview: Record<string, unknown> }

    expect(result.preview.journal_entry_preview).toBeNull()
  })

  it('stages it paid to the account a store books Klarna to: that account debited, no 1510', async () => {
    const { supabase, setTable, findCall } = setup({ accounting_method: 'accrual', defer_invoice_booking: false }, draft())
    setTable('webshop_store_settings', { data: [{ payment_method_account_map: { klarna: { mode: 'book', account: '1517' } } }] })

    const result = (await markSent.execute(
      { invoice_id: INVOICE_ID, paid_at_issue_account: '1517' },
      'company-1', 'user-1', supabase as never, { type: 'api_key' } as never,
    )) as { staged: boolean; preview: Record<string, unknown> }

    expect(result.staged).toBe(true)
    const staged = stagedInsert(findCall) as { title: string; params: Record<string, unknown>; preview_data: Record<string, unknown> }
    expect(staged.params).toEqual({ invoice_id: INVOICE_ID, paid_at_issue: { account_number: '1517' } })
    const entry = result.preview.journal_entry_preview as { lines: PreviewLine[]; total_debit: number; total_credit: number }
    const byAccount = Object.fromEntries(entry.lines.map((l) => [l.account_number, l]))
    expect(byAccount['1517']).toMatchObject({ debit_amount: 12500, credit_amount: 0 })
    expect(byAccount['1510']).toBeUndefined()
    expect(entry.total_debit).toBe(entry.total_credit)
  })

  it.each([
    ['not_invoice', { document_type: 'proforma' }, [ITEM]],
    ['self_billed', { is_self_billed: true }, [ITEM]],
    ['periodisering', {}, [{ ...ITEM, accrual_period_start: '2026-11-01', accrual_period_end: '2027-10-31' }]],
    ['dated_ahead', { invoice_date: '2099-01-01' }, [ITEM]],
  ])('refuses %s at staging with INVOICE_PAID_AT_ISSUE_NOT_ALLOWED', async (reason, overrides, items) => {
    const { supabase, setTable, findCall } = setup({ accounting_method: 'accrual' }, draft(overrides))
    setTable('invoice_items', { data: items })

    const error = (await markSent
      .execute(
        { invoice_id: INVOICE_ID, paid_at_issue_account: '1930' },
        'company-1', 'user-1', supabase as never, { type: 'api_key' } as never,
      )
      .catch((err: unknown) => err)) as { code?: string; message?: string; remediation?: { tool?: string } } | undefined

    expect(error).toMatchObject({ code: 'INVOICE_PAID_AT_ISSUE_NOT_ALLOWED' })
    expect(error?.message).toContain(reason)
    expect(error?.remediation?.tool).toBe('gnubok_mark_invoice_as_sent')
    expect(findCall('pending_operations', 'insert')).toBeUndefined()
  })
})

// crm#2080: the seller's and the buyer's name and address (ML 17 kap 24 §
// p.5-6), refused at staging by the verdict the approval's issuable gives.
describe('gnubok_mark_invoice_as_sent / gnubok_send_invoice: names and addresses', () => {
  const nameOnly = { name: 'Testkund AB', email: 'ekonomi@example.com', address_line1: null, postal_code: null, city: null, country: 'SE' }
  const run = (tool: typeof markSent, supabase: unknown) =>
    tool.execute({ invoice_id: INVOICE_ID }, 'company-1', 'user-1', supabase as never, { type: 'api_key' } as never)

  it('refuses a company without an address and stages nothing', async () => {
    for (const tool of [markSent, sendInvoice]) {
      const { supabase, findCall } = setup({ accounting_method: 'accrual', address_line1: null, postal_code: null, city: null }, sentInvoice({ status: 'draft', invoice_number: null }))
      await expect(run(tool, supabase)).rejects.toMatchObject({ code: 'INVOICE_SEND_SELLER_ADDRESS_MISSING' })
      expect(findCall('pending_operations', 'insert')).toBeUndefined()
    }
  })

  it('refuses a buyer without an address over 4 000 kr and stages nothing', async () => {
    for (const tool of [markSent, sendInvoice]) {
      const { supabase, findCall } = setup({ accounting_method: 'accrual' }, sentInvoice({ status: 'draft', invoice_number: null, customer: nameOnly }))
      await expect(run(tool, supabase)).rejects.toMatchObject({ code: 'INVOICE_SEND_BUYER_ADDRESS_MISSING' })
      expect(findCall('pending_operations', 'insert')).toBeUndefined()
    }
  })

  it('stages a förenklad faktura without the buyer address with the note', async () => {
    for (const tool of [markSent, sendInvoice]) {
      const { supabase, findCall } = setup(
        { accounting_method: 'accrual' },
        sentInvoice({ status: 'draft', invoice_number: null, total: 1250, total_sek: 1250, customer: nameOnly }),
      )
      await run(tool, supabase)
      expect(String(stagedInsert(findCall).preview_data.compliance_warning)).toContain('BUYER_ADDRESS_MISSING')
    }
  })

  it('stages a förenklad faktura without the company address with the note', async () => {
    for (const tool of [markSent, sendInvoice]) {
      const { supabase, findCall } = setup(
        { accounting_method: 'accrual', address_line1: null, postal_code: null, city: null },
        sentInvoice({ status: 'draft', invoice_number: null, total: 1250, total_sek: 1250 }),
      )
      await run(tool, supabase)
      expect(String(stagedInsert(findCall).preview_data.compliance_warning)).toContain('SELLER_ADDRESS_MISSING')
    }
  })

  it('stages a sale to a private person without either address, with no note', async () => {
    const privatePerson = { ...nameOnly, customer_type: 'individual' }
    for (const tool of [markSent, sendInvoice]) {
      const { supabase, findCall } = setup(
        { accounting_method: 'accrual', address_line1: null, postal_code: null, city: null },
        sentInvoice({ status: 'draft', invoice_number: null, customer: privatePerson }),
      )
      await run(tool, supabase)
      expect(stagedInsert(findCall).preview_data.compliance_warning).toBeUndefined()
    }
  })

  it('refuses construction work for a private person without the address, from the lines', async () => {
    const privatePerson = { ...nameOnly, customer_type: 'individual' }
    for (const tool of [markSent, sendInvoice]) {
      const { supabase, findCall } = setup(
        { accounting_method: 'accrual' },
        sentInvoice({ status: 'draft', invoice_number: null, customer: privatePerson }),
        [{ ...ITEM, deduction_type: 'rot' }],
      )
      await expect(run(tool, supabase)).rejects.toMatchObject({ code: 'INVOICE_SEND_BUYER_ADDRESS_MISSING' })
      expect(findCall('pending_operations', 'insert')).toBeUndefined()
    }
  })
})

// The approval's issue step refuses these every time (issuable): said while the
// invoice is staged, so nobody approves a send that cannot go through.
describe('gnubok_mark_invoice_as_sent / gnubok_send_invoice: what the approval always refuses', () => {
  const draft = (overrides: Record<string, unknown> = {}) => sentInvoice({ status: 'draft', invoice_number: null, ...overrides })
  const refusalOf = async (tool: typeof markSent, supabase: unknown) =>
    (await Promise.resolve(tool.execute({ invoice_id: INVOICE_ID }, 'company-1', 'user-1', supabase as never, { type: 'api_key' } as never)).then(
      () => null,
      (err: unknown) => err,
    )) as { code: string; message: string; messageEn?: string; remediation?: { tool?: string; args?: unknown } } | null

  it.each([['markSent', markSent], ['sendInvoice', sendInvoice]])('%s: a company with nothing to pay to', async (_name, tool) => {
    const { supabase, findCall } = setup({ accounting_method: 'accrual', bankgiro: null }, draft())

    const refusal = await refusalOf(tool, supabase)

    expect(refusal).toMatchObject({ code: 'INVOICE_SEND_PAYMENT_ACCOUNT_MISSING' })
    expect(refusal!.message).toContain('inget bankgiro, plusgiro, Swish-nummer eller bankkonto')
    expect(refusal!.messageEn).toContain('no bankgiro, plusgiro, Swish number or bank account')
    expect(findCall('pending_operations', 'insert')).toBeUndefined()
  })

  it.each([['markSent', markSent], ['sendInvoice', sendInvoice]])('%s: a currency with no account chosen names the tool that chooses it', async (_name, tool) => {
    const { supabase, findCall } = setup({ accounting_method: 'accrual' }, draft({ currency: 'EUR', exchange_rate: 11.45 }))

    const refusal = await refusalOf(tool, supabase)

    expect(refusal).toMatchObject({
      code: 'INVOICE_SEND_PAYMENT_ACCOUNT_MISSING',
      remediation: { tool: 'gnubok_set_invoice_payee_default', args: { currency: 'EUR' } },
    })
    expect(refusal!.message).toContain('inget bankkonto är valt för EUR')
    expect(findCall('pending_operations', 'insert')).toBeUndefined()
  })

  it.each([['markSent', markSent], ['sendInvoice', sendInvoice]])('%s: a VAT-registered company without its VAT number', async (_name, tool) => {
    const { supabase, findCall } = setup({ accounting_method: 'accrual', vat_registered: true, vat_number: null }, draft())

    expect(await refusalOf(tool, supabase)).toMatchObject({ code: 'INVOICE_SEND_VAT_NUMBER_MISSING' })
    expect(findCall('pending_operations', 'insert')).toBeUndefined()
  })

  it.each([['markSent', markSent], ['sendInvoice', sendInvoice]])('%s: a draft in euro without a rate is staged, the approval reads one', async (_name, tool) => {
    const settings = { accounting_method: 'cash', invoice_payment_accounts: { EUR: { iban: 'SE4550000000058398257466', bic: 'ESSESESS' } } }
    const euro = draft({ invoice_date: '2026-06-15', currency: 'EUR', exchange_rate: null, subtotal_sek: null, vat_amount_sek: null, total_sek: null })

    const { supabase, findCall } = setup(settings, euro)
    expect(await refusalOf(tool, supabase)).toBeNull()
    expect(findCall('pending_operations', 'insert')).toBeDefined()
  })

  it('the account the invoice chose is read as the approval freezes it, and nothing is written', async () => {
    const chosen = { payment_cash_account_id: 'ca-1', payment_details: null }
    const account = { id: 'ca-1', ledger_account: '1930', enabled: true, invoice_payee: true, currency: 'SEK', bankgiro: '991-2346' }

    // The company has no details of its own; the chosen account does.
    const usable = setup({ accounting_method: 'accrual', bankgiro: null }, draft(chosen))
    usable.setTable('cash_accounts', { data: account })
    expect(await refusalOf(markSent, usable.supabase)).toBeNull()
    expect(usable.findCall('invoices', 'update')).toBeUndefined()

    // Turned off since the invoice chose it.
    const disabled = setup({ accounting_method: 'accrual' }, draft(chosen))
    disabled.setTable('cash_accounts', { data: { ...account, enabled: false } })
    expect(await refusalOf(markSent, disabled.supabase)).toMatchObject({ code: 'INVOICE_SEND_PAYMENT_ACCOUNT_INVALID' })
    expect(disabled.findCall('pending_operations', 'insert')).toBeUndefined()
  })

  it('marking a credit note sent: the code its approval answers with', async () => {
    for (const [credited, code] of [['inv-0', 'INVOICE_SEND_CREDIT_NOTE_DRAFT'], [null, 'INVOICE_CREDIT_NOTE_NOT_ISSUABLE']] as const) {
      const { supabase, findCall } = setup({ accounting_method: 'accrual' }, draft({ credited_invoice_id: credited, total: -1250, total_sek: -1250 }))
      expect(await refusalOf(markSent, supabase)).toMatchObject({ code })
      expect(findCall('pending_operations', 'insert')).toBeUndefined()
    }
  })

  it('settings that cannot be read claim nothing: the approval decides', async () => {
    const { supabase, setTable, findCall } = setup({ accounting_method: 'accrual' }, draft())
    setTable('company_settings', (chain) =>
      chain.some((c) => c.method === 'select' && c.args[0] === '*')
        ? { data: null, error: { message: 'canceling statement due to statement timeout', code: '57014' } }
        : { data: { entity_type: 'enskild_firma', accounting_method: 'accrual' } },
    )

    expect(await refusalOf(markSent, supabase)).toBeNull()
    expect(findCall('pending_operations', 'insert')).toBeDefined()
  })
})

// crm#1202: sending a quote sends the quote. It books nothing even under
// faktureringsmetoden, and its next step is the customer's answer, never a
// payment.
describe('gnubok_send_invoice: a delivery note', () => {
  it('is refused at staging by the rule the approval applies: it is marked sent, never emailed', async () => {
    const { supabase } = setup(
      { accounting_method: 'accrual', defer_invoice_booking: false },
      sentInvoice({ status: 'draft', invoice_number: 'D-1', document_type: 'delivery_note' }),
    )

    await expect(
      sendInvoice.execute({ invoice_id: INVOICE_ID }, 'company-1', 'user-1', supabase as never, { type: 'api_key' } as never),
    ).rejects.toMatchObject({ code: 'INVOICE_SEND_DELIVERY_NOTE' })
  })
})

describe('gnubok_send_invoice: a quote', () => {
  it('stages the quote with no verifikat and points at the decision, not at payment', async () => {
    const { supabase, findCall } = setup(
      { accounting_method: 'accrual', defer_invoice_booking: false },
      sentInvoice({ status: 'draft', invoice_number: 'OF-001', document_type: 'quote', quote_status: 'open' }),
    )

    const result = (await sendInvoice.execute(
      { invoice_id: INVOICE_ID }, 'company-1', 'user-1', supabase as never, { type: 'api_key' } as never,
    )) as { preview: Record<string, unknown>; next: { tool: string; description: string; args: Record<string, unknown> } }

    expect(stagedInsert(findCall).title).toBe('Skicka: OF-001 till ekonomi@example.com')
    expect(result.preview.will_post_journal_entry).toBe(false)
    expect(result.next.tool).toBe('gnubok_set_quote_status')
    expect(result.next.args).toMatchObject({ invoice_id: INVOICE_ID })
    expect(result.next.description).toContain('gnubok_convert_invoice')
  })

  it('still points a faktura at payment', async () => {
    const { supabase } = setup(
      { accounting_method: 'accrual', defer_invoice_booking: false },
      sentInvoice({ status: 'draft', invoice_number: 'F-007' }),
    )

    const result = (await sendInvoice.execute(
      { invoice_id: INVOICE_ID }, 'company-1', 'user-1', supabase as never, { type: 'api_key' } as never,
    )) as { next: { tool: string } }

    expect(result.next.tool).toBe('gnubok_mark_invoice_as_paid')
  })
})

describe('an invoice with öre: the preview shows the "Att betala" the approval books', () => {
  const ORE = { total: 687.5, total_sek: 687.5, subtotal: 550, subtotal_sek: 550, vat_amount: 137.5, vat_amount_sek: 137.5, remaining_amount: 687.5 }
  const ORE_ITEM = { ...ITEM, unit_price: 550, line_total: 550, vat_amount: 137.5 }

  type Door = [name: string, method: 'cash' | 'accrual', run: (supabase: unknown) => Promise<unknown>, state: Record<string, unknown>]
  const issuePaid = (supabase: unknown) => markSent.execute(
    { invoice_id: INVOICE_ID, paid_at_issue_account: '1930' },
    'company-1', 'user-1', supabase as never, { type: 'api_key' } as never,
  )
  const doors: Door[] = [
    ['mark paid under kontantmetoden', 'cash', (supabase) => markPaid.execute(
      { invoice_id: INVOICE_ID, payment_date: '2026-09-15' },
      'company-1', 'user-1', supabase as never, { type: 'api_key' } as never,
    ), {}],
    ['issue it paid under faktureringsmetoden', 'accrual', issuePaid, { status: 'draft', invoice_number: null, invoice_date: '2026-10-17' }],
    ['mark paid with 1510 at the exact amount', 'accrual', (supabase) => markPaid.execute(
      { invoice_id: INVOICE_ID, payment_date: '2026-09-15' },
      'company-1', 'user-1', supabase as never, { type: 'api_key' } as never,
    ), { journal_entry_id: 'je-sale' }],
  ]

  async function preview([, method, run, state]: Door, overrides: Record<string, unknown>, settings: Record<string, unknown>, account: unknown = null) {
    const { supabase, setTable, findCall } = setup(
      { accounting_method: method, defer_invoice_booking: false, ...settings },
      sentInvoice({ ...ORE, ...state, ...overrides }),
      [ORE_ITEM],
    )
    setTable('chart_of_accounts', { data: account })
    const result = (await run(supabase)) as { preview: { journal_entry_preview: { lines: PreviewLine[]; total_debit: number; total_credit: number } } }
    const entry = result.preview.journal_entry_preview
    const staged = stagedInsert(findCall)
    expect(staged.preview_data.journal_entry_preview).toEqual(entry)
    // What is approved is what is shown: the approval books it so, whatever is set by then.
    expect(staged.params.ore_rounding).toBe(entry.lines.some((line) => line.account_number === '3740'))
    expect(entry.total_debit).toBe(entry.total_credit)
    return entry.lines
      .map((line) => [line.account_number, line.debit_amount, line.credit_amount])
      .sort((a, b) => String(a[0]).localeCompare(String(b[0])))
  }

  const SALE = [['2611', 0, 137.5], ['3001', 0, 550]]
  const RECEIVABLE = [['1510', 0, 687.5]]
  const ORE_UP = ['3740', 0, 0.5]

  describe.each(doors)('%s', (...door) => {
    const cleared = door[0].includes('1510') ? RECEIVABLE : SALE
    const entry = (...rows: unknown[][]) => [...cleared, ...rows].sort((a, b) => String(a[0]).localeCompare(String(b[0])))
    const ROUNDED = entry(['1930', 688, 0], ORE_UP)
    const EXACT = entry(['1930', 687.5, 0])

    it("rounds by the invoice's choice, else by the company's", async () => {
      expect(await preview(door, { ore_rounding: true }, { ore_rounding: false })).toEqual(ROUNDED)
      expect(await preview(door, { ore_rounding: null }, { ore_rounding: true })).toEqual(ROUNDED)
      expect(await preview(door, { ore_rounding: false }, { ore_rounding: true })).toEqual(EXACT)
      expect(await preview(door, { ore_rounding: null }, { ore_rounding: false })).toEqual(EXACT)
    })

    it('shows the exact total when the company has switched 3740 off', async () => {
      expect(await preview(door, { ore_rounding: true }, {}, { is_active: false })).toEqual(EXACT)
    })

    it('an invoice that did not go out from here: a payment of it shows the exact total, one issued now rounds', async () => {
      vi.mocked(isPaidAsPrinted).mockResolvedValue(false)
      expect(await preview(door, { ore_rounding: true }, {})).toEqual(door[2] === issuePaid ? ROUNDED : EXACT)
      vi.mocked(isPaidAsPrinted).mockResolvedValue(true)
    })

    it('says nothing of öre in the proposal when the lines could not be shown', async () => {
      const { supabase, setTable, findCall } = setup(
        { accounting_method: door[1], defer_invoice_booking: false },
        sentInvoice({ ...ORE, ...door[3], ore_rounding: true }),
        [ORE_ITEM],
      )
      setTable('chart_of_accounts', { data: null, error: { code: '57014', message: 'statement timeout' } })
      const result = (await door[2](supabase)) as { preview: { journal_entry_preview: unknown } }

      expect(result.preview.journal_entry_preview).toBeNull()
      expect(stagedInsert(findCall).params).not.toHaveProperty('ore_rounding')
    })
  })

  it('says nothing of öre in the proposal for an invoice without any', async () => {
    const { supabase, findCall } = setup({ accounting_method: 'accrual', defer_invoice_booking: false }, sentInvoice({ journal_entry_id: 'je-sale' }), [ITEM])
    await markPaid.execute(
      { invoice_id: INVOICE_ID, payment_date: '2026-09-15' },
      'company-1', 'user-1', supabase as never, { type: 'api_key' } as never,
    )
    expect(stagedInsert(findCall).params).not.toHaveProperty('ore_rounding')
  })
})
