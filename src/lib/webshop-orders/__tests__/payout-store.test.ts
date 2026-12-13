import { describe, expect, it, vi } from 'vitest'
import { withdrawWebshopPayouts } from '../payout-store'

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
