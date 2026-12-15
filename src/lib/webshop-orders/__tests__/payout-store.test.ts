import { describe, expect, it, vi } from 'vitest'
import { kustomPayoutExternalId } from '../kustom-settlement'
import { webshopPayoutExternalId, withdrawWebshopPayouts } from '../payout-store'

/** A service client that records the delete's filters and answers `error`. */
function deleteClient(error: { message: string } | null = null) {
  const filters: unknown[][] = []
  const builder = {
    delete: vi.fn(() => builder),
    eq: vi.fn((...args: unknown[]) => (filters.push(['eq', ...args]), builder)),
    in: vi.fn((...args: unknown[]) => (filters.push(['in', ...args]), builder)),
    is: vi.fn((...args: unknown[]) => (filters.push(['is', ...args]), builder)),
    then: (resolve: (value: { error: typeof error }) => unknown) => resolve({ error }),
  }
  const from = vi.fn(() => builder)
  return { client: { from } as never, from, filters }
}

describe('withdrawWebshopPayouts', () => {
  it('removes the company\'s payouts no bank row has claimed and no verifikat books', async () => {
    const { client, from, filters } = deleteClient()
    await withdrawWebshopPayouts(client, 'company-1', ['payout-a', 'payout-b'])
    expect(from).toHaveBeenCalledWith('webshop_payouts')
    expect(filters).toEqual([
      ['eq', 'company_id', 'company-1'],
      ['in', 'external_id', ['payout-a', 'payout-b']],
      ['is', 'transaction_id', null],
      ['is', 'journal_entry_id', null],
    ])
  })

  it('asks the database nothing without a payout to withdraw', async () => {
    const { client, from } = deleteClient()
    await withdrawWebshopPayouts(client, 'company-1', [])
    expect(from).not.toHaveBeenCalled()
  })

  it('throws when the delete fails', async () => {
    const { client } = deleteClient({ message: 'boom' })
    await expect(withdrawWebshopPayouts(client, 'company-1', ['payout-a'])).rejects.toThrow('boom')
  })
})

describe('webshopPayoutExternalId', () => {
  // Frozen: the key every stored payout is found by.
  it('is {platform}_{store scope}_payout_{key}', () => {
    expect(webshopPayoutExternalId('kustom', 'M100', 'PAY123')).toBe('kustom_M100_payout_PAY123')
    expect(webshopPayoutExternalId('klarna', 'K55', '2026-12-01/7')).toBe('klarna_K55_payout_2026-12-01/7')
  })

  it("is the key Kustom's settlement report stores its payout under", () => {
    const report = { merchantId: 'M100', reference: 'PAY123', payoutDate: '2026-11-19', settlement: 934.37 }
    expect(kustomPayoutExternalId(report)).toBe(webshopPayoutExternalId('kustom', 'M100', 'PAY123'))
    expect(kustomPayoutExternalId({ ...report, reference: null })).toBe('kustom_M100_payout_2026-11-19_934.37')
  })
})
