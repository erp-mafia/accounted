import { beforeEach, describe, expect, it, vi } from 'vitest'
const { pairable, topology, settlement } = vi.hoisted(() => ({ pairable: vi.fn(), topology: vi.fn(), settlement: vi.fn() }))
vi.mock('@/lib/cash-accounts/service', () => ({ findPairableCashAccountByIban: pairable, loadCounterLegTopology: topology }))
vi.mock('@/lib/bookkeeping/settlement-account', () => ({ resolveSettlementAccount: settlement }))
import { leadWithOwnAccount, loadOwnAccountTransfers } from '../own-account-proposal'
import { whyKeyFor, type BookingProposal } from '@/lib/bookkeeping/proposal'

const business = '00000000-0000-4000-8000-000000000100', savings = '00000000-0000-4000-8000-000000000200'
const ibanS = 'SE0098765432109876543210'
const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
const row = (over = {}) => ({ id: 'out', amount: -1000, currency: 'SEK', cash_account_id: business, counterparty_iban: 'SE00 9876 5432 1098 7654 3210', journal_entry_id: null, ...over }) as Parameters<typeof loadOwnAccountTransfers>[2][number]
function supabaseWith(ibans: (string | null)[]) {
  const q = { select: () => q, eq: () => q, not: async () => ({ data: ibans.map((iban) => ({ iban })), error: null }) }
  return { from: () => q } as never
}
const noTwins = { foreignLedgers: new Set<string>(), orphaned: new Set<string>(), contextFor: () => ({ twins: new Set<string>() }) }

beforeEach(() => {
  vi.clearAllMocks()
  pairable.mockResolvedValue({ id: savings, ledger_account: '1935', currency: 'SEK', name: 'Sparkonto' })
  topology.mockResolvedValue(noTwins)
  settlement.mockResolvedValue('1930')
})

describe('a move between two of the company\'s own accounts, named by the counterparty IBAN', () => {
  it('proposes the other account for an open row whose counterparty IBAN is the company\'s own', async () => {
    const out = await loadOwnAccountTransfers(supabaseWith([ibanS, null]), 'c', [row(), row({ id: 'in', amount: 1000 })], log as never)
    const p = out.get('out')!
    expect(p).toMatchObject({ source: 'own_account', transfer_account: '1935', requires_review: true, debit_account: '1935', credit_account: '1930' })
    expect(p.name_sv).toBe('Överföring till 1935 Sparkonto')
    expect(out.get('in')!.name_sv).toBe('Överföring från 1935 Sparkonto')
    expect(out.get('in')).toMatchObject({ debit_account: '1930', credit_account: '1935' })
    expect(pairable).toHaveBeenCalledWith(expect.anything(), 'c', 'SE00 9876 5432 1098 7654 3210', { excludeCashAccountId: business })
    expect(whyKeyFor(p)).toEqual({ key: 'rec_why_own_account' })
  })

  it('books against the row\'s own ledger, not the 1930 placeholder', async () => {
    settlement.mockResolvedValue('1935')
    pairable.mockResolvedValue({ id: business, ledger_account: '1930', currency: 'SEK', name: 'Northmill' })
    const out = await loadOwnAccountTransfers(supabaseWith(['SE0012345678901234567890']), 'c',
      [row({ id: 'in', amount: 1000, cash_account_id: savings, counterparty_iban: 'SE0012345678901234567890' })], log as never)
    expect(out.get('in')).toMatchObject({ debit_account: '1935', credit_account: '1930', transfer_account: '1930', name_sv: 'Överföring från 1930 Northmill' })
  })

  it('asks nothing for a booked row, a foreign currency row or an IBAN that is not the company\'s', async () => {
    const out = await loadOwnAccountTransfers(supabaseWith([ibanS]), 'c',
      [row({ journal_entry_id: 'je' }), row({ id: 'eur', currency: 'EUR' }), row({ id: 'supplier', counterparty_iban: 'SE0011111111111111111111' }), row({ id: 'none', counterparty_iban: null })], log as never)
    expect(out.size).toBe(0)
    expect(pairable).not.toHaveBeenCalled()
  })

  it('proposes nothing against the row\'s own ledger, a twin, a left-behind or a foreign ledger, or no single pairable account', async () => {
    const cases: [() => void, string][] = [
      [() => settlement.mockResolvedValue('1935'), 'own ledger'],
      [() => topology.mockResolvedValue({ ...noTwins, contextFor: () => ({ twins: new Set(['1935']) }) }), 'twin'],
      [() => topology.mockResolvedValue({ ...noTwins, orphaned: new Set(['1935']) }), 'left behind'],
      [() => pairable.mockResolvedValue({ id: savings, ledger_account: '1935', currency: 'EUR', name: null }), 'foreign'],
      [() => pairable.mockResolvedValue(null), 'none'],
      [() => pairable.mockResolvedValue({ id: savings, ledger_account: '2890', currency: 'SEK', name: null }), 'not cash'],
    ]
    for (const [arrange, label] of cases) {
      pairable.mockResolvedValue({ id: savings, ledger_account: '1935', currency: 'SEK', name: 'Sparkonto' }); topology.mockResolvedValue(noTwins); settlement.mockResolvedValue('1930')
      arrange()
      expect((await loadOwnAccountTransfers(supabaseWith([ibanS]), 'c', [row()], log as never)).size, label).toBe(0)
    }
  })

  it('leads the row and drops another proposal of the same move', () => {
    const transfer = { template_id: 'own_account:1935', transfer_account: '1935' } as BookingProposal
    const list = [{ template_id: 'catalog:x' }, { template_id: 'precedent:1935', transfer_account: '1935' }] as BookingProposal[]
    expect(leadWithOwnAccount(list, transfer).map((p) => p.template_id)).toEqual(['own_account:1935', 'catalog:x'])
  })
})
