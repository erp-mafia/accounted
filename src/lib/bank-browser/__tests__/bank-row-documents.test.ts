import { describe, expect, it, vi } from 'vitest'
vi.mock('server-only', () => ({}))
vi.mock('@/lib/core/documents/document-service', () => ({ uploadDocument: vi.fn() }))
vi.mock('@/lib/transactions/document-attach', () => ({ attachDocumentToTransaction: vi.fn() }))
import { bankDocumentName, matchBankItems, type BankRow } from '../bank-row-documents'

const row = (id: string, date: string, amount: number, description: string | null = null): BankRow =>
  ({ id, date, amount, description, document_id: null, merchant_name: null, counterparty_account: null, counterparty_iban: null, journal_entry_id: null })
const item = (key: string, date: string, amountOre: number, text: string | null = null) => ({ key, date, amountOre, text })

describe('pairing the bank\'s items with the company\'s rows', () => {
  it('pairs one row and one item on the same day and amount', () => {
    const matched = matchBankItems([row('r1', '2026-12-11', -700), row('r2', '2026-12-10', 1500)], [item('a', '2026-12-11', -70000), item('b', '2026-12-10', 150000)])
    expect([...matched].map(([id, i]) => [id, i.key])).toEqual([['r1', 'a'], ['r2', 'b']])
  })

  it('pairs by the text when a day has the same amount twice, and leaves what stays ambiguous', () => {
    const rows = [row('r1', '2026-12-01', -100, 'Alfa'), row('r2', '2026-12-01', -100, 'Beta'), row('r3', '2026-12-02', -5, 'Gamma'), row('r4', '2026-12-02', -5, 'Gamma')]
    const items = [item('a', '2026-12-01', -10000, 'beta'), item('b', '2026-12-01', -10000, ' Alfa '), item('c', '2026-12-02', -500, 'Gamma'), item('d', '2026-12-02', -500, 'Gamma')]
    const matched = matchBankItems(rows, items)
    expect(matched.get('r1')?.key).toBe('b')
    expect(matched.get('r2')?.key).toBe('a')
    expect(matched.has('r3') || matched.has('r4')).toBe(false)
  })

  it('never pairs across a different amount or day', () => {
    expect(matchBankItems([row('r1', '2026-12-11', -700)], [item('a', '2026-12-11', -70001), item('b', '2026-12-12', -70000)]).size).toBe(0)
  })

  it('names the file after the bank, kind, day and row, without path characters', () => {
    expect(bankDocumentName('Northmill', 'kvittens', '2026-12-11', 'a/b: "c"')).toBe('Northmill kvittens 2026-12-11 a b c.pdf')
    expect(bankDocumentName('Avanza', 'köpnota', '2026-12-03', null)).toBe('Avanza köpnota 2026-12-03.pdf')
    expect(bankDocumentName('Avanza', 'räntedragning', '2026-11-30', 'Utlåningsränta', 'png')).toBe('Avanza räntedragning 2026-11-30 Utlåningsränta.png')
  })
})
