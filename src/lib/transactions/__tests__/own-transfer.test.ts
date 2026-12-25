/**
 * A transfer between two of the company's own accounts, proposed from its two
 * open bank rows (../own-transfer.ts), through proposeForTransactions: both
 * rows name the other's account, everything that says a row is something else
 * withholds it, the company's own word stays in the lead, and the proposal
 * always opens a review. Which rows pair is tested beside the rule
 * (lib/bookkeeping/__tests__/own-transfer-partner.test.ts), and that the pair
 * never becomes two verifikat in tests/pg/own-transfer-pair.pg.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createRowsMockSupabase, makeCategorizationTemplate, makeTransaction } from '@/tests/helpers'
import en from '@/messages/en.json'
import sv from '@/messages/sv.json'
import type { CounterpartyTemplateMatch } from '@/lib/bookkeeping/counterparty-templates'
import { accountProposal, categorizeArgsFor, categorizeBodyFor, whyKeyFor, whyTextSv, type BookingProposal } from '@/lib/bookkeeping/proposal'
import type { Transaction } from '@/types'
import { rowProposal } from '../category-suggestions'
import { DIRECT_BOOKING_ON, reviewReason } from '../direct-booking'

const { counterparts, suggested, clearingPropose } = vi.hoisted(() => ({
  counterparts: vi.fn(),
  suggested: vi.fn(),
  clearingPropose: vi.fn(),
}))
vi.mock('@/lib/bookkeeping/counterparty-templates', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/bookkeeping/counterparty-templates')>()),
  findCounterpartyTemplatesBatch: counterparts,
}))
vi.mock('@/lib/transactions/category-suggestions', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/transactions/category-suggestions')>()),
  getSuggestedTemplates: suggested,
}))
vi.mock('@/lib/composition/clearing-proposals', () => ({
  CLEARING_PROPOSERS: [{ id: 'fake', module: 'pos', propose: clearingPropose }],
}))

import { proposeForTransactions } from '../propose'
import { leadWithOwnTransfer, ownTransferProposal } from '../own-transfer'

const COMPANY = 'company-1'

const cashAccount = (id: string, ledger_account: string, over: Record<string, unknown> = {}) => ({
  id, company_id: COMPANY, ledger_account, name: null, currency: 'SEK', kind: 'bank', enabled: true, iban: null, bank_connection_id: null, ...over,
})
const MAIN = cashAccount('cash-1930', '1930', { name: 'Företagskonto' })
const SAVINGS = cashAccount('cash-1940', '1940', { name: 'Sparkonto' })

const row = (id: string, amount: number, cash_account_id: string, over: Partial<Transaction> = {}): Transaction =>
  makeTransaction({
    id, amount, cash_account_id, company_id: COMPANY, date: '2026-12-03', currency: 'SEK',
    description: 'Överföring', original_description: 'Överföring', merchant_name: null, document_id: null, journal_entry_id: null,
    ...over,
  })
const out = row('tx-out', -5000, 'cash-1930')
const into = row('tx-in', 5000, 'cash-1940')

interface Scene {
  accounts?: Record<string, unknown>[]
  inbox?: Record<string, unknown>[]
  orgNumber?: string
  /** What the proposals are asked for; every open row when left out. */
  ask?: Transaction[]
}

async function propose(open: Transaction[], scene: Scene = {}) {
  const mock = createRowsMockSupabase({
    mapping_rules: [],
    company_settings: [{ company_id: COMPANY, entity_type: 'aktiebolag', vat_registered: true, org_number: scene.orgNumber ?? null }],
    extension_data: [],
    transaction_assistant_reads: [],
    agent_memory: [],
    bank_connections: [{ id: 'conn-live', company_id: COMPANY, status: 'active' }, { id: 'conn-old', company_id: COMPANY, status: 'revoked' }],
    cash_accounts: scene.accounts ?? [MAIN, SAVINGS],
    open_bank_rows: open as unknown as Record<string, unknown>[],
    invoice_inbox_items: scene.inbox ?? [],
  })
  const { proposals } = await proposeForTransactions(mock.supabase as unknown as SupabaseClient, COMPANY, scene.ask ?? open)
  return { proposals, mock }
}

/** The other account each row's transfer proposal names, or null. */
async function named(open: Transaction[], scene: Scene = {}): Promise<Record<string, string | null>> {
  const { proposals } = await propose(open, scene)
  return Object.fromEntries(Object.entries(proposals).map(([id, list]) => [id, list.find((p) => p.source === 'transfer')?.transfer_account ?? null]))
}
const BOTH = { 'tx-out': '1940', 'tx-in': '1930' }
const NEITHER = { 'tx-out': null, 'tx-in': null }

const catalog = (): BookingProposal =>
  accountProposal({ id: 'catalog-guess', source: 'catalog', account: '6570', label: 'Bankkostnader', category: 'expense_bank_fees', vat_treatment: 'exempt', amount: -5000, confidence: 0.4 })

beforeEach(() => {
  vi.clearAllMocks()
  counterparts.mockResolvedValue(new Map<string, CounterpartyTemplateMatch>())
  suggested.mockImplementation(async () => [catalog()])
  clearingPropose.mockResolvedValue(new Map())
})

describe('proposeForTransactions: a transfer between two own accounts', () => {
  it('leads both rows with the other account, with no moms and the arguments that book it', async () => {
    const { proposals } = await propose([out, into])
    const [sent, received] = [rowProposal(proposals['tx-out'])!, rowProposal(proposals['tx-in'])!]
    expect(sent).toMatchObject({
      template_id: 'transfer:1940',
      source: 'transfer',
      name_sv: 'Överföring mellan egna konton',
      debit_account: '1940',
      credit_account: '1930',
      transfer_account: '1940',
      vat_treatment: 'exempt',
      transfer_pair: { transaction_id: 'tx-in', date: '2026-12-03', account: '1940', account_name: 'Sparkonto', way: 'to' },
    })
    expect(received).toMatchObject({ template_id: 'transfer:1930', debit_account: '1930', credit_account: '1930', transfer_account: '1930', transfer_pair: { transaction_id: 'tx-out', way: 'from' } })
    expect(categorizeBodyFor(sent)).toEqual({ is_business: true, category: 'expense_other', account_override: '1940', vat_treatment: 'exempt', proposal_id: 'transfer:1940' })
    expect(categorizeArgsFor(received)).toEqual({ category: 'income_other', account_override: '1930', vat_treatment: 'exempt', proposal_id: 'transfer:1930' })
    // The catalog's guess stays below it for the picker.
    expect(proposals['tx-out'].map((p) => p.source)).toEqual(['transfer', 'catalog'])
  })

  it('always opens a review', async () => {
    const { proposals } = await propose([out, into])
    for (const id of ['tx-out', 'tx-in']) expect(reviewReason(rowProposal(proposals[id])!, DIRECT_BOOKING_ON)).toBe('evidence')
  })

  it('says which account and which day the other row has, in the app and to an agent', async () => {
    const { proposals } = await propose([out, { ...into, date: '2026-12-04' }])
    const [sent, received] = [rowProposal(proposals['tx-out'])!, rowProposal(proposals['tx-in'])!]
    expect(whyKeyFor(sent)).toEqual({ key: 'rec_why_transfer_to', values: { account: '1940 Sparkonto', date: '2026-12-04' } })
    expect(whyKeyFor(received)).toEqual({ key: 'rec_why_transfer_from', values: { account: '1930 Företagskonto', date: '2026-12-03' } })
    expect(sv.tx_quick_review.rec_why_transfer_to).toBe('Samma belopp kom in på {account} {date}')
    expect(sv.tx_quick_review.rec_why_transfer_from).toBe('Samma belopp gick ut från {account} {date}')
    expect(en.tx_quick_review).toMatchObject({ rec_why_transfer_to: expect.any(String), rec_why_transfer_from: expect.any(String) })
    expect(sent.description_sv).toBe('Samma belopp kom in på 1940 Sparkonto 2026-12-04')
    expect(whyTextSv(received)).toContain('Samma belopp gick ut från 1930 Företagskonto 2026-12-03')
    // Two rows a day apart are a transfer less often than two on one day.
    const sameDay = rowProposal((await propose([out, into])).proposals['tx-out'])!
    expect(sent.confidence).toBeLessThan(sameDay.confidence)
  })

  it('proposes it for a row whose other side is not among the rows asked about', async () => {
    expect(await named([out, into], { ask: [out] })).toEqual({ 'tx-out': '1940' })
    expect(await named([out, into], { ask: [into] })).toEqual({ 'tx-in': '1930' })
  })

  it('proposes nothing once the other row is booked, ignored or private: it is then no open row', async () => {
    expect(await named([out], { ask: [out] })).toEqual({ 'tx-out': null })
  })

  it.each<[string, Partial<Transaction>]>([
    ['an invoice', { invoice_id: 'inv-1' }],
    ['a suggested invoice', { potential_invoice_id: 'inv-1' }],
    ['a supplier invoice', { supplier_invoice_id: 'sup-1' }],
    ['a suggested supplier invoice', { potential_supplier_invoice_id: 'sup-1' }],
    ['a suggested ROT/RUT payout', { potential_rot_rut_payout_request_id: 'rot-1' }],
    ['a suggested verifikat', { potential_journal_entry_id: 'je-1' }],
    ['a verifikat that is not posted', { journal_entry_id: 'je-draft' }],
    ['an underlag', { document_id: 'doc-1' }],
    ['a sale Stripe made as the seller', { stripe_managed_payments: true }],
  ])('withholds the pair when either row has %s', async (_what, match) => {
    expect(await named([{ ...out, ...match }, into])).toEqual(NEITHER)
    expect(await named([out, { ...into, ...match }])).toEqual(NEITHER)
    // Also when the row with the match was not asked about.
    expect(await named([out, { ...into, ...match }], { ask: [out] })).toEqual({ 'tx-out': null })
  })

  it("withholds a payment only the company's own OCR names", async () => {
    const paid = { ...out, description: '1655446688087', original_description: '1655446688087' }
    expect(await named([paid, into], { orgNumber: '554466-8808' })).toEqual(NEITHER)
    expect(await named([paid, into], { orgNumber: '556012-3456' })).toEqual(BOTH)
  })

  it('withholds a payment to Skatteverket', async () => {
    expect(await named([{ ...out, description: 'SKATTEVERKET', original_description: 'SKATTEVERKET' }, into])).toEqual(NEITHER)
  })

  it('withholds the pair when an inbox document is matched to either row, or an open one names it as its payment', async () => {
    const item = (over: Record<string, unknown>) => ({
      id: 'item-1', company_id: COMPANY, matched_transaction_id: null, bank_match_transaction_id: null,
      created_supplier_invoice_id: null, created_journal_entry_id: null, routed_to_arkiv_at: null, ...over,
    })
    for (const id of ['tx-out', 'tx-in']) {
      expect(await named([out, into], { inbox: [item({ matched_transaction_id: id })] })).toEqual(NEITHER)
      expect(await named([out, into], { inbox: [item({ bank_match_transaction_id: id })] })).toEqual(NEITHER)
    }
    // A document handled elsewhere no longer waits for this payment.
    expect(await named([out, into], { inbox: [item({ bank_match_transaction_id: 'tx-out', created_journal_entry_id: 'je-9' })] })).toEqual(BOTH)
  })

  it('withholds the pair when a clearing proposal knows the money in, asked about or not', async () => {
    const payout = accountProposal({ id: 'clearing:pos:card', source: 'clearing', account: '1686', label: 'Kortutbetalning', category: 'income_other', vat_treatment: 'exempt', amount: 5000 })
    clearingPropose.mockImplementation(async (_s: unknown, _c: unknown, asked: Array<{ id: string }>) =>
      new Map(asked.filter((r) => r.id === 'tx-in').map((r) => [r.id, payout])))
    expect(await named([out, into])).toEqual(NEITHER)
    expect(await named([out, into], { ask: [out] })).toEqual({ 'tx-out': null })
  })

  it('takes only switched-on kronor accounts on 19xx that no live account has replaced', async () => {
    const onto = (over: Record<string, unknown>) => named([out, into], { accounts: [MAIN, { ...SAVINGS, ...over }] })
    expect(await onto({})).toEqual(BOTH)
    expect(await onto({ enabled: false })).toEqual(NEITHER)
    expect(await onto({ currency: 'EUR' })).toEqual(NEITHER)
    expect(await onto({ ledger_account: '2890', kind: 'card' })).toEqual(NEITHER)
    expect(await onto({ ledger_account: '1686' })).toEqual(NEITHER)
    // Left behind by a reconnect: the live account on the same IBAN took its place.
    const live = cashAccount('cash-1950', '1950', { iban: 'IBAN-1', bank_connection_id: 'conn-live' })
    expect(await named([out, into], { accounts: [MAIN, { ...SAVINGS, iban: 'IBAN-1', bank_connection_id: 'conn-old' }, live] })).toEqual(NEITHER)
  })

  it('a failed read leaves the list as the other sources make it', async () => {
    const mock = createRowsMockSupabase({ mapping_rules: [], company_settings: [], cash_accounts: [MAIN, SAVINGS] })
    mock.setTable('open_bank_rows', { data: null, error: { message: 'timeout' } })
    const { proposals } = await proposeForTransactions(mock.supabase as unknown as SupabaseClient, COMPANY, [out])
    expect(proposals['tx-out'].map((p) => p.source)).toEqual(['catalog'])
  })
})

describe('what the pair asks the database for', () => {
  it('one read of the open rows, narrowed to both signs of the amounts and the days around them, however many rows are asked about', async () => {
    const asked = Array.from({ length: 50 }, (_, i) => row(`tx-${i}`, -(100 + i), 'cash-1930', { date: i < 25 ? '2026-12-03' : '2026-12-10' }))
    const { mock } = await propose(asked)
    expect(mock.findCalls('open_bank_rows', 'select')).toHaveLength(1)
    expect(mock.findCall('open_bank_rows', 'gte')).toEqual(['date', '2026-12-01'])
    expect(mock.findCall('open_bank_rows', 'lte')).toEqual(['date', '2026-12-12'])
    const [column, amounts] = mock.findCall('open_bank_rows', 'in') as [string, number[]]
    expect(column).toBe('amount')
    expect(amounts).toHaveLength(100)
    expect(amounts.slice(0, 2)).toEqual([100, -100])
    // No pair: nothing more is read for it.
    expect(mock.findCalls('invoice_inbox_items', 'select')).toEqual([])
  })

  it('no read of the open rows for a company with one account, or for rows with no account', async () => {
    const single = await propose([out, into], { accounts: [MAIN] })
    expect(single.mock.findCalls('open_bank_rows', 'select')).toEqual([])
    const none = await propose([{ ...out, cash_account_id: null }])
    expect(none.mock.findCalls('cash_accounts', 'select')).toEqual([])
  })

  it('a read that may be cut off proves no pair', async () => {
    const crowd = Array.from({ length: 998 }, (_, i) => row(`z-${i}`, 5000, 'cash-1940', { date: '2026-12-05' }))
    expect((await named([out, into, ...crowd.slice(0, 900)], { ask: [out] }))['tx-out']).toBe('1940')
    expect((await named([out, into, ...crowd], { ask: [out] }))['tx-out']).toBeNull()
  })
})

describe('leadWithOwnTransfer: where the transfer goes among the row’s proposals', () => {
  const transfer = ownTransferProposal(out, into, { ledger: '1940', name: null })
  const on = (source: BookingProposal['source'], account: string, over: Partial<BookingProposal> = {}): BookingProposal => ({
    ...accountProposal({ id: `${source}:${account}`, source, account, label: account, category: 'expense_other', vat_treatment: 'exempt', amount: -5000 }),
    ...over,
  })
  const order = (...list: BookingProposal[]) => leadWithOwnTransfer(list, transfer).map((p) => p.source)

  it('after the company’s own word, ahead of everything else', () => {
    expect(order(on('rule', '2893', { rule_own: true }), on('catalog', '6570'))).toEqual(['rule', 'transfer', 'catalog'])
    expect(order(on('counterparty', '2893', { rule_mode: 'propose' }), on('assistant', '6570'))).toEqual(['counterparty', 'transfer', 'assistant'])
    expect(order(on('counterparty', '2893', { rule_mode: 'auto' }))).toEqual(['counterparty', 'transfer'])
    expect(order(on('counterparty', '2440', { rule_mode: 'proposed', clears_invoices: true }))).toEqual(['counterparty', 'transfer'])
    expect(order(on('precedent', '2893'), on('memory', '2890'), on('assistant', '6570'))).toEqual(['precedent', 'memory', 'transfer', 'assistant'])
    expect(order(on('assistant', '6570'), on('catalog', '6570'))).toEqual(['transfer', 'assistant', 'catalog'])
    expect(order()).toEqual(['transfer'])
  })

  it('ahead of a counterpart no person has confirmed, one the read contests, and a system default', () => {
    expect(order(on('counterparty', '2893', { rule_mode: 'proposed' }))).toEqual(['transfer', 'counterparty'])
    expect(order(on('counterparty', '2893', { rule_mode: 'propose', rule_import_unconfirmed: true }))).toEqual(['transfer', 'counterparty'])
    expect(order(on('counterparty', '2893', { rule_mode: 'propose', contested: true }))).toEqual(['transfer', 'counterparty'])
    expect(order(on('rule', '6570', { rule_own: false }))).toEqual(['transfer', 'rule'])
  })

  it('not at all when the company’s own word already books the same transfer', () => {
    expect(order(on('counterparty', '1940', { rule_mode: 'propose' }), on('catalog', '6570'))).toEqual(['counterparty', 'catalog'])
    expect(order(on('precedent', '1940'))).toEqual(['precedent'])
  })

  it('a learned counterpart a person confirmed leads the row in the whole list too', async () => {
    const template = makeCategorizationTemplate({ id: 'cp-1', counterparty_name: 'överföring', debit_account: '2893', credit_account: '1930', vat_treatment: null, vat_account: null, mode: 'propose', occurrence_count: 4, source: 'user_approved' })
    counterparts.mockResolvedValue(new Map([['tx-out', { template, confidence: 0.8, matchMethod: 'exact_alias' }]]))
    const { proposals } = await propose([out, into])
    expect(proposals['tx-out'].map((p) => p.source)).toEqual(['counterparty', 'transfer', 'catalog'])
    expect(proposals['tx-in'].map((p) => p.source)).toEqual(['transfer', 'catalog'])
  })
})
