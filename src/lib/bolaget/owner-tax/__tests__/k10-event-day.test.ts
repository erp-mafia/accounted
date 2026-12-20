/**
 * The K10 year read through the real aktiebok code (share-register.ts and
 * register-state.ts), not a mocked register: who held the shares at the
 * start of the year is who owned them on that day (IL 57:11), so an entry
 * made after the register was taken into use counts from the day of the
 * event it records (occurred_on), not from the day it was entered.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'
import type { OperationContext } from '@/lib/operations/types'

vi.mock('@/lib/bolaget/capital/dividends', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/bolaget/capital/dividends')>()),
  loadDividends: vi.fn(),
  loadDistributions: vi.fn(),
  payoutsNotCountedAsReceived: vi.fn(),
  equityPayoutsAwaitingRecipients: vi.fn().mockResolvedValue([]),
}))
vi.mock('@/lib/bolaget/capital/contributions', () => ({ loadContributions: vi.fn() }))
vi.mock('@/lib/bolaget/capital/ku31', () => ({ loadKu31Settings: vi.fn() }))
vi.mock('@/lib/bolaget/people', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/lib/bolaget/people')>()), loadRegisterParties: vi.fn() }))
vi.mock('../payroll', async (importOriginal) => ({ ...(await importOriginal<typeof import('../payroll')>()), loadPayrollCashPay: vi.fn() }))
vi.mock('../ledger', async (importOriginal) => ({ ...(await importOriginal<typeof import('../ledger')>()), accountRangeMovement: vi.fn(), accountRangeBalance: vi.fn() }))
vi.mock('@/lib/dates/iso', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/lib/dates/iso')>()), todayIsoStockholm: () => '2026-12-04' }))

const { loadDividends, loadDistributions, payoutsNotCountedAsReceived } = await import('@/lib/bolaget/capital/dividends')
const { loadContributions } = await import('@/lib/bolaget/capital/contributions')
const { loadKu31Settings } = await import('@/lib/bolaget/capital/ku31')
const { loadRegisterParties } = await import('@/lib/bolaget/people')
const { loadPayrollCashPay } = await import('../payroll')
const { accountRangeMovement, accountRangeBalance } = await import('../ledger')
const { loadK10Year } = await import('../k10')

const COMPANY = '00000000-0000-4000-8000-00000000c001'
const OWNER = '00000000-0000-4000-8000-0000000b0001'
const BUYER = '00000000-0000-4000-8000-0000000b0002'
const CLASS_A = '00000000-0000-4000-8000-0000000ca001'

const PARTIES = new Map([
  [OWNER, { party_id: OWNER, name: 'Anna Ek', kind: 'person', org_number: null, personnummer_masked: null, foreign_id_masked: null, birth_date: null, address: null, email: null }],
  [BUYER, { party_id: BUYER, name: 'Bo Ek', kind: 'person', org_number: null, personnummer_masked: null, foreign_id_masked: null, birth_date: null, address: null, email: null }],
])

function ev(over: Record<string, unknown>) {
  return {
    id: `ev-${String(over.event_number)}`, event_date: '2025-10-10', occurred_on: null, kind: 'bildande', share_class_id: CLASS_A, to_share_class_id: null,
    from_party_id: null, to_party_id: OWNER, range_start: 1, range_end: 500, transfer_reason: null, price_total: 25_000, ratio: null, aktiebrev_number: null,
    aktiebrev_action: null, counterparty_party_id: null, note_status: null, corrects_event_id: null, registered_on: null, decision_id: null,
    document_id: null, journal_entry_id: null, note: null, created_at: '2026-12-04T13:00:00Z', created_via: 'app', ...over,
  }
}

/**
 * A register set up with the formation on its own day, the setup completed,
 * the formation voided by a rättelse and entered again the day it is made
 * (event_date today, occurred_on the formation day), voided and entered once
 * more: the only formation that counts is dated the day it was entered.
 */
const RE_ENTERED = [
  ev({ event_number: 1 }),
  ev({ event_number: 2, kind: 'anteckning', event_date: '2026-12-04', share_class_id: null, to_party_id: null, range_start: null, range_end: null, price_total: null, note: 'Aktieboken upplagd' }),
  ev({ event_number: 3, kind: 'rattelse', event_date: '2026-12-04', share_class_id: null, to_party_id: null, range_start: null, range_end: null, price_total: null, corrects_event_id: 'ev-1', note: 'Fel datum' }),
  ev({ event_number: 4, event_date: '2026-12-04', occurred_on: '2025-10-10' }),
  ev({ event_number: 5, kind: 'rattelse', event_date: '2026-12-04', share_class_id: null, to_party_id: null, range_start: null, range_end: null, price_total: null, corrects_event_id: 'ev-4', note: 'Fel datum' }),
  ev({ event_number: 6, event_date: '2026-12-04', occurred_on: '2025-10-10' }),
]

let mock: ReturnType<typeof createTableMockSupabase>
let ctx: OperationContext

function withEvents(events: unknown[]) {
  mock.setTable('share_register_events', { data: events })
}

beforeEach(() => {
  vi.clearAllMocks()
  mock = createTableMockSupabase({
    share_register_settings: { data: { is_avstamningsbolag: false, setup_completed_at: '2026-12-04T13:27:00Z' } },
    share_classes: { data: [{ id: CLASS_A, code: 'A', name: null, votes_per_share: 1, forbehall_samtycke: false, forbehall_forkop: false, forbehall_hembud: false, forbehall_omvandling: false, forbehall_inlosen: false, forbehall_text: null, bolagsordning_reference: null }] },
    company_settings: { data: { aktiekapital: 25_000, antal_aktier: 500 } },
    k10_owner_inputs: { data: [] },
  })
  ctx = { supabase: mock.supabase as never, companyId: COMPANY, userId: 'user-1', log: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() } as never }
  withEvents(RE_ENTERED)
  vi.mocked(loadDividends).mockResolvedValue([])
  vi.mocked(loadDistributions).mockResolvedValue(new Map())
  vi.mocked(payoutsNotCountedAsReceived).mockResolvedValue([])
  vi.mocked(loadContributions).mockResolvedValue([])
  vi.mocked(loadKu31Settings).mockResolvedValue(null as never)
  vi.mocked(accountRangeMovement).mockResolvedValue(0)
  vi.mocked(accountRangeBalance).mockResolvedValue(0)
  vi.mocked(loadRegisterParties).mockImplementation(async (_c, ids) => new Map(ids.filter((id) => PARTIES.has(id)).map((id) => [id, PARTIES.get(id)!])) as never)
  vi.mocked(loadPayrollCashPay).mockResolvedValue({ year: 2025, total: 0, runs: 0, payments: [], opening_balances: [], opening_balance_amount: 0, board_fees: [], employees: [] })
})

describe('loadK10Year: the shares at the start of the year are those owned on that day', () => {
  it('counts a formation entered after the register was taken into use from the day of the formation', async () => {
    const view = await loadK10Year(ctx, 2026)
    expect(view).toMatchObject({ applies: true, not_applicable: null, total_shares_at_start: 500, famansforetag: { value: true, confirmed: false } })
    expect(view.owners.map((o) => [o.party_id, o.shares_at_start])).toEqual([[OWNER, 500]])
    // The formation's price is the omkostnadsbelopp.
    expect(view.owners[0]!.cost_basis).toMatchObject({ register_amount: 25_000, complete: true })
  })

  it('counts a sale entered late for the buyer, from the day of the sale', async () => {
    withEvents([
      ev({ event_number: 1, event_date: '2024-03-01' }),
      ev({ event_number: 2, kind: 'overlatelse', event_date: '2026-02-10', occurred_on: '2025-11-15', from_party_id: OWNER, to_party_id: BUYER, transfer_reason: 'kop', price_total: 90_000 }),
    ])
    const view = await loadK10Year(ctx, 2026)
    expect(view.owners.map((o) => [o.party_id, o.shares_at_start])).toEqual([[BUYER, 500]])
    expect(view.owners[0]!.cost_basis).toMatchObject({ register_amount: 90_000, complete: true })
  })

  it('counts the pay from the day of a purchase entered the year after (57:16 a)', async () => {
    withEvents([
      ev({ event_number: 1, event_date: '2024-03-01' }),
      ev({ event_number: 2, kind: 'overlatelse', event_date: '2026-02-10', occurred_on: '2025-07-01', from_party_id: OWNER, to_party_id: BUYER, transfer_reason: 'kop', price_total: 90_000 }),
    ])
    const monthly = Array.from({ length: 12 }, (_, i) => ({ date: `2025-${String(i + 1).padStart(2, '0')}-25`, amount: 100_000 }))
    vi.mocked(loadPayrollCashPay).mockResolvedValue({ year: 2025, total: 1_200_000, runs: 12, opening_balance_amount: 0, payments: monthly, opening_balances: [], board_fees: [], employees: [{ employee_id: 'emp-bo', name: 'Bo Ek', amount: 1_200_000 }] })
    const bo = (await loadK10Year(ctx, 2026)).owners[0]!
    // July to December 2025: 600 000 of the year's 1 200 000.
    expect(bo.result!.lines.find((l) => l.key === 'payroll_owner_share')!.amount).toBe(600_000)
  })

  it('never counts a sale before the seller had the shares: it moves to the day the seller got them', async () => {
    // The seller bought on 2026-01-20 (entered that day) and the onward sale was said to have happened on 2025-12-01.
    withEvents([
      ev({ event_number: 1, event_date: '2024-03-01' }),
      ev({ event_number: 2, kind: 'overlatelse', event_date: '2026-01-20', from_party_id: OWNER, to_party_id: BUYER, transfer_reason: 'kop', price_total: 90_000 }),
      ev({ event_number: 3, kind: 'overlatelse', event_date: '2026-03-01', occurred_on: '2025-12-01', from_party_id: BUYER, to_party_id: OWNER, transfer_reason: 'kop', price_total: 95_000 }),
    ])
    const view = await loadK10Year(ctx, 2026)
    expect(view.owners.map((o) => [o.party_id, o.shares_at_start])).toEqual([[OWNER, 500]])
    expect(view.owners[0]!.cost_basis).toMatchObject({ register_amount: 25_000 })
  })
})
