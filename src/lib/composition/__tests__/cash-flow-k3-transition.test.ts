/**
 * The K3 transition plug-in (../cash-flow-k3-transition.ts) against the
 * ledger's contract (lib/reports/cash-flow-k3-transition.ts): owned by the
 * module of the leaves it calls, importing only those leaves, and calling
 * each unchanged, with the arguments the ledger passes. The leaves are
 * pinned by their own tests in lib/bokslut/k3-transition/__tests__.
 */
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'

const leaves = vi.hoisted(() => ({ loadK3TransitionForYear: vi.fn(), isK3TransitionVoucher: vi.fn() }))
vi.mock('@/lib/bokslut/k3-transition/transition-service', () => ({
  loadK3TransitionForYear: leaves.loadK3TransitionForYear,
}))
vi.mock('@/lib/bokslut/k3-transition/transition', () => ({
  isK3TransitionVoucher: leaves.isK3TransitionVoucher,
}))

import { CASH_FLOW_K3_TRANSITION } from '../cash-flow-k3-transition'
import { moduleForLibPath } from '@/lib/modules/resolve'
import { scanLibImports } from '@/lib/modules/__tests__/import-scan'

const LIB_ROOT = join(__dirname, '..', '..')
const LEAVES = ['bokslut/k3-transition/transition', 'bokslut/k3-transition/transition-service']
const supabase = { sentinel: 'client' } as unknown as SupabaseClient

beforeEach(() => {
  vi.clearAllMocks()
})

describe('CASH_FLOW_K3_TRANSITION', () => {
  it('is frozen, owned by the module of its leaves, and imports only those leaves', () => {
    expect(Object.isFrozen(CASH_FLOW_K3_TRANSITION)).toBe(true)
    for (const leaf of LEAVES) expect(CASH_FLOW_K3_TRANSITION.module, leaf).toBe(moduleForLibPath(leaf))
    const imported = scanLibImports(LIB_ROOT)
      .filter((edge) => edge.from === 'composition/cash-flow-k3-transition.ts')
      .map((edge) => edge.to)
      .sort()
    expect(imported).toEqual(LEAVES)
  })

  it('forYear: loadK3TransitionForYear with the same arguments, its result and failure untouched', async () => {
    const year = { id: 'fp-2024', period_start: '2024-01-01' }
    const transition = { journal_entry_id: 'je-1', transition_date: '2024-01-01' }
    leaves.loadK3TransitionForYear.mockResolvedValueOnce(transition)
    await expect(CASH_FLOW_K3_TRANSITION.forYear(supabase, 'company-1', year)).resolves.toBe(transition)
    expect(leaves.loadK3TransitionForYear).toHaveBeenCalledExactlyOnceWith(supabase, 'company-1', year)

    const failure = new Error('Kunde inte läsa övergången till K3: timeout')
    leaves.loadK3TransitionForYear.mockRejectedValueOnce(failure)
    await expect(CASH_FLOW_K3_TRANSITION.forYear(supabase, 'company-1', year)).rejects.toBe(failure)
  })

  it('booked: isK3TransitionVoucher with the same arguments, its answer untouched', () => {
    const entry = { id: 'je-1', entry_date: '2024-01-01', source_type: 'system', description: 'x' }
    const transition = { journal_entry_id: 'je-1', transition_date: '2024-01-01' }
    leaves.isK3TransitionVoucher.mockReturnValueOnce(true).mockReturnValueOnce(false)
    expect(CASH_FLOW_K3_TRANSITION.booked(entry, transition)).toBe(true)
    expect(CASH_FLOW_K3_TRANSITION.booked(entry, transition)).toBe(false)
    expect(leaves.isK3TransitionVoucher).toHaveBeenNthCalledWith(1, entry, transition)
  })
})
