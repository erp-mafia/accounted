import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'

const listAvailableSpendProviders = vi.fn()
vi.mock('@/lib/spend/service', () => ({
  listAvailableSpendProviders: (...args: unknown[]) => listAvailableSpendProviders(...args),
}))

import { loadSpendNotOfferedLines, spendNotOfferedLines } from '../spend-offer'

const supabase = {} as SupabaseClient
const load = () => loadSpendNotOfferedLines(supabase, 'company-1', 'user-1')

beforeEach(() => {
  vi.clearAllMocks()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('loadSpendNotOfferedLines', () => {
  it('says Kortköp cannot be connected when Connect offers the company no provider', async () => {
    listAvailableSpendProviders.mockResolvedValue({ ok: true, data: { providers: [] } })
    expect(await load()).toBe(spendNotOfferedLines())
    expect(listAvailableSpendProviders).toHaveBeenCalledWith(
      expect.objectContaining({ companyId: 'company-1', userId: 'user-1' }),
    )
    expect(spendNotOfferedLines()).toContain('Hänvisa inte till Kortköp')
  })

  it('keeps the refusal to Kortköp: a credit card can still come with the bank connection or from its statement', () => {
    const lines = spendNotOfferedLines()
    // The bank decides which accounts it sends, so no card is promised and none is ruled out.
    expect(lines).toContain('kreditkort hos en bank kan komma med i bankkopplingen')
    expect(lines).toContain('Inställningar → Källor → Bank')
    expect(lines).toContain('Lova inte')
    expect(lines).toContain('Lägg till konto → Företagskort')
    expect(lines).not.toMatch(/Att koppla företagskort/)
  })

  it('says the same on an installation without a connector key', async () => {
    listAvailableSpendProviders.mockResolvedValue({ ok: false, code: 'SPEND_CONNECT_UNCONFIGURED' })
    expect(await load()).toBe(spendNotOfferedLines())
  })

  it('says nothing when Connect offers a provider', async () => {
    listAvailableSpendProviders.mockResolvedValue({ ok: true, data: { providers: [{ ref: 'acme-spend' }] } })
    expect(await load()).toBeNull()
  })

  it('says nothing when the offer cannot be read', async () => {
    listAvailableSpendProviders.mockResolvedValue({ ok: false, code: 'SPEND_CONNECT_FAILED' })
    expect(await load()).toBeNull()
    listAvailableSpendProviders.mockRejectedValue(new Error('down'))
    expect(await load()).toBeNull()
  })

  it('does not hold up the answer for a Connect that does not answer', async () => {
    vi.useFakeTimers()
    listAvailableSpendProviders.mockReturnValue(new Promise(() => undefined))
    const pending = load()
    await vi.advanceTimersByTimeAsync(2_000)
    expect(await pending).toBeNull()
  })
})
