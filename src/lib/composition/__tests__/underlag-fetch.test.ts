/**
 * The underlag fetch plug-in (../underlag-fetch.ts) against the ledger's
 * contract (lib/bookkeeping/underlag-fetch-hold.ts): owned by the module of
 * the leaf it calls, importing only that leaf, and calling it unchanged. The
 * reading itself is pinned by lib/providers/__tests__/underlag-fetch.test.ts.
 */
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'

const leaves = vi.hoisted(() => ({ readUnderlagFetch: vi.fn() }))
vi.mock('@/lib/providers/underlag-fetch', () => ({ readUnderlagFetch: leaves.readUnderlagFetch }))

import { UNDERLAG_FETCH } from '../underlag-fetch'
import { moduleForLibPath } from '@/lib/modules/resolve'
import { scanLibImports } from '@/lib/modules/__tests__/import-scan'

const LIB_ROOT = join(__dirname, '..', '..')
const LEAF = 'providers/underlag-fetch'
const supabase = { sentinel: 'client' } as unknown as SupabaseClient

beforeEach(() => {
  vi.clearAllMocks()
})

describe('UNDERLAG_FETCH', () => {
  it('is frozen, owned by the module of its leaf, and imports only that leaf', () => {
    expect(Object.isFrozen(UNDERLAG_FETCH)).toBe(true)
    expect(UNDERLAG_FETCH.module).toBe(moduleForLibPath(LEAF))
    const imported = scanLibImports(LIB_ROOT)
      .filter((edge) => edge.from === 'composition/underlag-fetch.ts')
      .map((edge) => edge.to)
    expect(imported).toEqual([LEAF])
  })

  it('read: readUnderlagFetch with the same arguments, its result untouched', async () => {
    const fetch = { state: 'expected' }
    leaves.readUnderlagFetch.mockResolvedValueOnce(fetch)
    await expect(UNDERLAG_FETCH.read(supabase, 'company-1')).resolves.toBe(fetch)
    expect(leaves.readUnderlagFetch.mock.calls).toEqual([[supabase, 'company-1']])
  })

  it('read: passes a failure through untouched, so no door closes a year on an answer it did not get', async () => {
    const failure = new Error('timeout')
    leaves.readUnderlagFetch.mockRejectedValueOnce(failure)
    await expect(UNDERLAG_FETCH.read(supabase, 'company-1')).rejects.toBe(failure)
  })
})
