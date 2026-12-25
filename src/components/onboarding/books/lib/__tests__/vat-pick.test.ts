import { afterEach, describe, expect, it, vi } from 'vitest'
import { sparsePatchBody } from '@/lib/api/sparse-patch'
import { UpdateAccountSchema } from '@/lib/api/schemas'
import { updateAccount } from '@/lib/bookkeeping/chart-of-accounts-service'
import { resolveEffectiveVatRate } from '@/lib/reports/vat-revenue-accounts'
import { saveVatPick, type VatPick } from '../vat-pick'

/**
 * The picks run through the rule PUT /api/bookkeeping/accounts/[number] runs
 * (its schema and updateAccount) against one stored account, so what is judged
 * is the pair the kontoplan ends up with.
 */
function kontoplan(stored: { default_vat_treatment: string | null; default_vat_rate: number | null }) {
  const row = { account_number: '3010', account_name: 'Egen försäljning', account_class: 3, vat_box: null, ...stored }
  const query = {
    select: () => query,
    eq: () => query,
    update: (changes: object) => Object.assign(row, changes) && query,
    maybeSingle: async () => ({ data: { ...row }, error: null }),
    single: async () => ({ data: { ...row }, error: null }),
  }
  const ctx = { supabase: { from: () => query }, companyId: 'company-1', userId: 'user-1', log: { error: vi.fn(), warn: vi.fn() } }
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    if (init.method !== 'PUT' || url !== `/api/bookkeeping/accounts/${row.account_number}`) return new Response('{}', { status: 404 })
    const input = sparsePatchBody(UpdateAccountSchema).parse(JSON.parse(String(init.body)))
    const outcome = await updateAccount(ctx as never, row.account_number, input)
    return new Response('{}', { status: outcome.ok ? 200 : 400 })
  }))
  return row
}

afterEach(() => vi.unstubAllGlobals())

describe('the momskod picked in the books act', () => {
  const SATS: [VatPick, number][] = [['standard_25', 0.25], ['reduced_12', 0.12], ['reduced_6', 0.06], ['exempt', 0]]

  it.each(SATS)('stores %s with its own momssats, whatever was picked first', async (pick, rate) => {
    for (const [first] of SATS) {
      const row = kontoplan({ default_vat_treatment: null, default_vat_rate: null })
      await saveVatPick('3010', first)
      expect(await saveVatPick('3010', pick)).toBe(true)
      expect(row).toMatchObject({ default_vat_treatment: pick, default_vat_rate: rate })
      // What a sale on the account is then split at.
      expect(resolveEffectiveVatRate(row)).toBe(rate)
    }
  })

  it('says when the save was refused', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 500 })))
    expect(await saveVatPick('3010', 'standard_25')).toBe(false)
  })
})
