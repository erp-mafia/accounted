import { beforeEach, describe, expect, it, vi } from 'vitest'
const { upload, attach, details } = vi.hoisted(() => ({ upload: vi.fn(), attach: vi.fn(), details: vi.fn() }))
vi.mock('../payment-details-pdf', () => ({ buildPaymentDetailsPdf: details }))
vi.mock('server-only', () => ({}))
vi.mock('@/lib/core/documents/document-service', () => ({ uploadDocument: upload }))
vi.mock('@/lib/transactions/document-attach', () => ({ attachDocumentToTransaction: attach }))
import { applyNorthmillDetails, giroOfFacts, paymentOfRow, MAX_RECEIPTS_PER_SYNC } from '../sync-details'

const account = '00000000-0000-4000-8000-000000000100'
const tid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const pdf = Buffer.from('%PDF-1.4 receipt').toString('base64')
const completed = (over = {}) => ({ executionDate: '2026-12-11', amount: 700, message: 'Alfa', transferMethod: 'SwedishBankAccount', recipientName: 'Exempel Person', recipientAccount: '1234-5678901', recipientAccountType: 'SwedishAccountNumber', ...over })
const bankRow = (id: string, over = {}) => ({ id, date: '2026-12-11', amount: -700, description: 'Alfa', document_id: null, merchant_name: null, counterparty_account: null, counterparty_iban: null, journal_entry_id: null, ...over })

type Chain = { eq: (column: string, value: unknown) => Chain; gte: () => Chain; order: () => Chain; is: () => Chain; in: () => Chain; limit: () => Promise<unknown>; then: (resolve: (value: unknown) => void) => void }
/** Bank rows (one list, or per cash account), the company's cash accounts, and every write. */
function fakeSupabase(rows: unknown[] | Record<string, unknown[]>, cash: { id: string; iban: string | null }[] = [], documents: { id: string; file_name: string; upload_source: string | null }[] = [], links: { transaction_id: string }[] = []) {
  const updates: { values: unknown; id: unknown }[] = [], accountUpdates: { values: unknown; id: unknown }[] = []
  const supabase = {
    from: (table: string) => ({
      select: () => {
        const filter: Record<string, unknown> = {}
        const answer = () => ({ data: table === 'cash_accounts' ? cash : table === 'document_attachments' ? documents : table === 'transaction_voucher_links' ? links : Array.isArray(rows) ? rows : rows[filter.cash_account_id as string] ?? [], error: null })
        const q: Chain = { eq: (column, value) => { filter[column] = value; return q }, gte: () => q, order: () => q, is: () => q, in: () => q, limit: async () => answer(), then: (resolve) => resolve(answer()) }
        return q
      },
      update: (values: unknown) => {
        const filter: Record<string, unknown> = {}
        const q: Chain = { eq: (column, value) => { filter[column] = value; return q }, gte: () => q, order: () => q, is: () => q, in: () => q, limit: async () => ({ error: null }),
          then: (resolve) => { (table === 'cash_accounts' ? accountUpdates : updates).push({ values, id: filter.id }); resolve({ error: null }) } }
        return q
      },
    }),
  }
  return { supabase, updates, accountUpdates }
}
const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
const report = (transactions: unknown[], done: unknown[] = []) => ({ from: '2026-10-15', to: '2026-12-14', accounts: [{ cashAccountId: account, transactions, completed: done }] })

beforeEach(() => {
  vi.clearAllMocks()
  upload.mockResolvedValue({ id: 'doc-1' })
  attach.mockResolvedValue({ ok: true, data: {} })
  details.mockResolvedValue(Buffer.from('%PDF-1.4 combined'))
})

describe('the Northmill sync\'s details', () => {
  it('finds the executed payment of an outgoing row by day, amount and message, and only one', () => {
    expect(paymentOfRow(bankRow('r'), [completed()])?.recipientName).toBe('Exempel Person')
    expect(paymentOfRow(bankRow('r'), [completed(), completed()])).toBeNull()
    expect(paymentOfRow(bankRow('r', { amount: 700 }), [completed()])).toBeNull()
    expect(paymentOfRow(bankRow('r', { description: 'Beta' }), [completed()])).toBeNull()
  })

  it('finds a payment executed up to SETTLEMENT_DAYS before its row (a bankgiro payment lands the next banking day), never after', () => {
    const giro = completed({ executionDate: '2026-12-14', transferMethod: 'BankGiro', recipientName: 'Exempel Myndighet', recipientAccount: '1234-5678', recipientAccountType: 'BankGiroNumber' })
    expect(paymentOfRow(bankRow('r', { date: '2026-12-15' }), [giro])?.recipientName).toBe('Exempel Myndighet')
    expect(paymentOfRow(bankRow('r', { date: '2026-12-18' }), [giro])?.recipientName).toBe('Exempel Myndighet')
    expect(paymentOfRow(bankRow('r', { date: '2026-12-19' }), [giro])).toBeNull()
    expect(paymentOfRow(bankRow('r', { date: '2026-12-13' }), [giro])).toBeNull()
    // Two such payments in the window: neither is named.
    expect(paymentOfRow(bankRow('r', { date: '2026-12-15' }), [giro, { ...giro, executionDate: '2026-12-15' }])).toBeNull()
  })

  it('names where the money went and archives the bank\'s receipt on a row without underlag', async () => {
    const { supabase, updates } = fakeSupabase([bankRow('r1')])
    const fetch = vi.fn(async (asked: { cashAccountId: string; transactionId: string }[]) => asked.map((a) => ({ ...a, pdf })))
    const summary = await applyNorthmillDetails({ supabase: supabase as never, companyId: 'c', userId: 'u', log: log as never },
      report([{ transactionId: tid(1), type: 'OtherClientTransfer', title: 'Alfa', date: '2026-12-11', amount: -700 }], [completed()]), fetch)
    expect(summary).toEqual({ counterparties: 1, receipts: 1, transfers: 0 })
    expect(updates).toEqual([{ values: { merchant_name: 'Exempel Person', counterparty_account: '1234-5678901' }, id: 'r1' }])
    expect(fetch).toHaveBeenCalledWith([{ cashAccountId: account, transactionId: tid(1) }])
    // Where the money went, then the bank's receipt: one underlag.
    expect(details.mock.calls[0][0]).toMatchObject({ row: { id: 'r1' }, payment: { recipientName: 'Exempel Person' }, facts: [] })
    expect(details.mock.calls[0][1].toString()).toBe('%PDF-1.4 receipt')
    expect(upload.mock.calls[0][3]).toMatchObject({ name: 'Northmill betalning 2026-12-11 Alfa.pdf', type: 'application/pdf' })
    expect(upload.mock.calls[0][4]).toMatchObject({ idempotency_key: `northmill-payment:${tid(1)}`, extractionOwner: 'none' })
    expect(attach).toHaveBeenCalledWith(expect.anything(), 'r1', 'doc-1')
  })

  it('leaves a booked row\'s names, a named row\'s names and a documented row\'s underlag as they are', async () => {
    const { supabase, updates } = fakeSupabase([bankRow('r1', { journal_entry_id: 'je', document_id: 'd' }), bankRow('r2', { date: '2026-12-10', merchant_name: 'Kept', counterparty_account: 'kept' })])
    const fetch = vi.fn(async () => [])
    const summary = await applyNorthmillDetails({ supabase: supabase as never, companyId: 'c', userId: 'u', log: log as never }, report([
      { transactionId: tid(1), type: null, title: 'Alfa', date: '2026-12-11', amount: -700 },
      { transactionId: tid(2), type: null, title: 'Alfa', date: '2026-12-10', amount: -700 },
    ], [completed(), completed({ executionDate: '2026-12-10' })]), fetch)
    expect(updates).toEqual([])
    expect(summary.counterparties).toBe(0)
    expect(fetch).toHaveBeenCalledWith([{ cashAccountId: account, transactionId: tid(2) }])
  })

  it('asks for at most MAX_RECEIPTS_PER_SYNC receipts, the newest rows first', async () => {
    const days = Array.from({ length: MAX_RECEIPTS_PER_SYNC + 5 }, (_, i) => `2026-11-${String(i + 1).padStart(2, '0')}`)
    const { supabase } = fakeSupabase(days.map((d, i) => bankRow(`r${i}`, { date: d, amount: -(i + 1) })))
    const fetch = vi.fn(async (_asked: { cashAccountId: string; transactionId: string }[]) => [] as { cashAccountId: string; transactionId: string; pdf: string }[])
    await applyNorthmillDetails({ supabase: supabase as never, companyId: 'c', userId: 'u', log: log as never },
      report(days.map((d, i) => ({ transactionId: tid(i + 1), type: null, title: null, date: d, amount: -(i + 1) }))), fetch)
    const asked = fetch.mock.calls[0][0]
    expect(asked).toHaveLength(MAX_RECEIPTS_PER_SYNC)
    expect(asked[0].transactionId).toBe(tid(days.length))
  })

  it('does nothing with an answer it cannot read', async () => {
    const fetch = vi.fn()
    expect(await applyNorthmillDetails({ supabase: {} as never, companyId: 'c', userId: 'u', log: log as never }, { accounts: 'x' }, fetch)).toEqual({ counterparties: 0, receipts: 0, transfers: 0 })
    expect(fetch).not.toHaveBeenCalled()
  })
})

describe('a move between two of the company\'s own Northmill accounts', () => {
  const savings = '00000000-0000-4000-8000-000000000200', other = '00000000-0000-4000-8000-000000000300'
  const ibanA = 'SE0012345678901234567890', ibanS = 'SE0098765432109876543210'
  const move = (n: number, amount: number, over = {}) => ({ transactionId: tid(n), type: 'OwnAccountTransfer', title: 'sparande', date: '2026-12-03', amount, ...over })
  const two = (a: unknown[], s: unknown[], ibans: [string | null, string | null] = [ibanA, ibanS]) => ({ from: '2026-10-15', to: '2026-12-14', accounts: [
    { cashAccountId: account, iban: ibans[0], transactions: a, completed: [] }, { cashAccountId: savings, iban: ibans[1], transactions: s, completed: [] }] })
  const rows = (over: Record<string, unknown> = {}) => ({
    [account]: [bankRow('out', { date: '2026-12-03', amount: -1000, description: 'sparande', document_id: 'd', ...(over.out as object) })],
    [savings]: [bankRow('in', { date: '2026-12-03', amount: 1000, description: 'sparande', document_id: 'd', ...(over.in as object) })],
  })
  const none = vi.fn(async () => [])

  it('stores each account\'s IBAN and names the other account on both legs', async () => {
    const { supabase, updates, accountUpdates } = fakeSupabase(rows(), [{ id: account, iban: null }, { id: savings, iban: null }])
    const summary = await applyNorthmillDetails({ supabase: supabase as never, companyId: 'c', userId: 'u', log: log as never }, two([move(1, -1000)], [move(2, 1000)]), none)
    expect(accountUpdates).toEqual([{ values: { iban: ibanA }, id: account }, { values: { iban: ibanS }, id: savings }])
    expect(updates).toEqual([{ values: { counterparty_iban: ibanS }, id: 'out' }, { values: { counterparty_iban: ibanA }, id: 'in' }])
    expect(summary.transfers).toBe(2)
  })

  it('names nothing on an account whose IBAN is another, or another account\'s, and leaves booked or named rows', async () => {
    // The savings account carries another IBAN: neither leg can name it, and its own leg is not named.
    let fake = fakeSupabase(rows(), [{ id: account, iban: ibanA }, { id: savings, iban: 'SE0011111111111111111111' }])
    let summary = await applyNorthmillDetails({ supabase: fake.supabase as never, companyId: 'c', userId: 'u', log: log as never }, two([move(1, -1000)], [move(2, 1000)]), none)
    expect(fake.accountUpdates).toEqual([]); expect(fake.updates).toEqual([]); expect(summary.transfers).toBe(0)
    // The savings IBAN is a third cash account's: not stored, not named.
    fake = fakeSupabase(rows(), [{ id: account, iban: null }, { id: savings, iban: null }, { id: other, iban: 'SE00 9876 5432 1098 7654 3210' }])
    summary = await applyNorthmillDetails({ supabase: fake.supabase as never, companyId: 'c', userId: 'u', log: log as never }, two([move(1, -1000)], [move(2, 1000)]), none)
    expect(fake.accountUpdates).toEqual([{ values: { iban: ibanA }, id: account }]); expect(fake.updates).toEqual([])
    // A booked leg and a leg already naming a counterparty stay as they are.
    fake = fakeSupabase(rows({ out: { journal_entry_id: 'je' }, in: { counterparty_iban: 'kept' } }), [{ id: account, iban: ibanA }, { id: savings, iban: ibanS }])
    summary = await applyNorthmillDetails({ supabase: fake.supabase as never, companyId: 'c', userId: 'u', log: log as never }, two([move(1, -1000)], [move(2, 1000)]), none)
    expect(fake.updates).toEqual([]); expect(summary.transfers).toBe(0)
  })

  it('names no leg when the other side is not exactly one own-account move of the opposite amount', async () => {
    for (const [a, s] of [
      [[move(1, -1000)], [move(2, 900)]],
      [[move(1, -1000)], [move(2, 1000, { type: 'Payment' })]],
      [[move(1, -1000, { type: 'OtherClientTransfer' })], [move(2, 1000)]],
    ]) {
      const fake = fakeSupabase(rows({ in: { amount: (s[0] as { amount: number }).amount } }), [{ id: account, iban: ibanA }, { id: savings, iban: ibanS }])
      await applyNorthmillDetails({ supabase: fake.supabase as never, companyId: 'c', userId: 'u', log: log as never }, two(a, s), none)
      // Both legs must be the bank's own-account move: one alone says nothing about the other.
      expect(fake.updates).toEqual([])
    }
  })
})

describe('the underlag of a row the sync can say more about', () => {
  const fetchAll = vi.fn(async (asked: { cashAccountId: string; transactionId: string }[]) => asked.map((a) => ({ ...a, pdf })))
  const giroFacts = [{ label: 'Bankgironummer', text: '999-0003' }, { label: 'Transaktionsdatum', text: '15 dec. 2026' }]

  it('reads the giro from the detail view and names it on the row when no payment says more', async () => {
    expect(giroOfFacts(giroFacts)).toEqual({ account: '999-0003', type: 'BankGiroNumber' })
    expect(giroOfFacts([{ label: 'Plusgironummer', text: '12345-5' }])).toEqual({ account: '12345-5', type: 'PlusGiroNumber' })
    expect(giroOfFacts([{ label: 'Bankgironummer', text: 'okänt' }, { label: 'Transaktionstyp', text: '999-0003' }])).toBeNull()
    const { supabase, updates } = fakeSupabase([bankRow('r1', { date: '2026-12-15', description: '40012345678' })])
    const summary = await applyNorthmillDetails({ supabase: supabase as never, companyId: 'c', userId: 'u', log: log as never },
      report([{ transactionId: tid(1), type: 'BankGiroPayment', title: '40012345678', date: '2026-12-15', amount: -700, facts: giroFacts }]), fetchAll)
    expect(updates).toEqual([{ values: { counterparty_account: '999-0003', merchant_name: null }, id: 'r1' }])
    expect(summary).toMatchObject({ counterparties: 1, receipts: 1 })
    expect(details.mock.calls[0][0]).toMatchObject({ payment: null, facts: giroFacts })
  })

  it('replaces only the plain receipt an earlier sync gave an open row, never another underlag or a booked row\'s', async () => {
    const rows = [
      bankRow('plain', { date: '2026-12-15', description: 'X', document_id: 'doc-plain' }),
      bankRow('other', { date: '2026-12-14', description: 'X', document_id: 'doc-other' }),
      bankRow('booked', { date: '2026-12-13', description: 'X', document_id: 'doc-booked', journal_entry_id: 'je' }),
    ]
    const documents = [
      { id: 'doc-plain', file_name: 'Northmill kvittens 2026-12-15 X.pdf', upload_source: 'system' },
      { id: 'doc-other', file_name: 'Faktura.pdf', upload_source: 'upload' },
      { id: 'doc-booked', file_name: 'Northmill kvittens 2026-12-13 X.pdf', upload_source: 'system' },
    ]
    const { supabase } = fakeSupabase(rows, [], documents)
    await applyNorthmillDetails({ supabase: supabase as never, companyId: 'c', userId: 'u', log: log as never }, report([
      { transactionId: tid(1), type: null, title: 'X', date: '2026-12-15', amount: -700, facts: giroFacts },
      { transactionId: tid(2), type: null, title: 'X', date: '2026-12-14', amount: -700, facts: giroFacts },
      { transactionId: tid(3), type: null, title: 'X', date: '2026-12-13', amount: -700, facts: giroFacts },
    ]), fetchAll)
    expect(fetchAll).toHaveBeenCalledWith([{ cashAccountId: account, transactionId: tid(1) }])
    expect(attach).toHaveBeenCalledTimes(1)
    expect(attach).toHaveBeenCalledWith(expect.anything(), 'plain', 'doc-1')
  })

  it('gives money in, and a row the sync knows nothing more about, the bank\'s plain receipt', async () => {
    const { supabase } = fakeSupabase([bankRow('in', { amount: 700 }), bankRow('out', { date: '2026-12-10', description: 'Beta' })])
    await applyNorthmillDetails({ supabase: supabase as never, companyId: 'c', userId: 'u', log: log as never }, report([
      { transactionId: tid(1), type: 'Payment', title: 'Alfa', date: '2026-12-11', amount: 700, facts: giroFacts },
      { transactionId: tid(2), type: null, title: 'Beta', date: '2026-12-10', amount: -700 },
    ]), fetchAll)
    expect(details).not.toHaveBeenCalled()
    expect(upload.mock.calls.map((c) => c[3].name)).toEqual(['Northmill kvittens 2026-12-11 Alfa.pdf', 'Northmill kvittens 2026-12-10 Beta.pdf'])
  })

  it('fetches no receipt for a booked row, by pointer or by link: the sync brings underlag for what is to be booked', async () => {
    const rows = [
      bankRow('open', { date: '2026-12-15', description: 'X' }),
      bankRow('pointer', { date: '2026-12-14', description: 'X', journal_entry_id: 'je' }),
      bankRow('linked', { date: '2026-12-13', description: 'X' }),
    ]
    const { supabase } = fakeSupabase(rows, [], [], [{ transaction_id: 'linked' }])
    await applyNorthmillDetails({ supabase: supabase as never, companyId: 'c', userId: 'u', log: log as never }, report([
      { transactionId: tid(1), type: null, title: 'X', date: '2026-12-15', amount: -700 },
      { transactionId: tid(2), type: null, title: 'X', date: '2026-12-14', amount: -700 },
      { transactionId: tid(3), type: null, title: 'X', date: '2026-12-13', amount: -700 },
    ]), fetchAll)
    expect(fetchAll).toHaveBeenCalledWith([{ cashAccountId: account, transactionId: tid(1) }])
    expect(attach).toHaveBeenCalledTimes(1)
    expect(attach).toHaveBeenCalledWith(expect.anything(), 'open', 'doc-1')
  })

  it('archives nothing for a row whose details page could not be built', async () => {
    details.mockRejectedValueOnce(new Error('broken'))
    const { supabase } = fakeSupabase([bankRow('r1')])
    await applyNorthmillDetails({ supabase: supabase as never, companyId: 'c', userId: 'u', log: log as never },
      report([{ transactionId: tid(1), type: null, title: 'Alfa', date: '2026-12-11', amount: -700, facts: giroFacts }]), fetchAll)
    expect(upload).not.toHaveBeenCalled()
  })
})
