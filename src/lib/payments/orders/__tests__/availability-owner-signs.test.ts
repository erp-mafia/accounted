/**
 * Which accounts a signing asks no number for because the server names the
 * company's owner (withOwnerSigns in ../availability.ts): a private agreement
 * on a self-hosted installation that pays through a connector key, with an
 * owner that can be read. Nowhere else is anything read or marked.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'
import { withOwnerSigns } from '../availability'
import type { PayableAccount } from '../payment-accounts'

const accountOf = (id: string, context: 'private' | 'corporate'): PayableAccount => ({
  id,
  name: null,
  ledger_account: '1930',
  iban: 'SE4550000000058398257466',
  bank_name: 'Swedbank',
  payable: true,
  reason: null,
  account_context: context,
  is_primary: false,
})
const ACCOUNTS = [accountOf('private-1', 'private'), accountOf('corporate-1', 'corporate')]

function company(companyRow: Record<string, unknown> | null, companyError = false) {
  const db = createTableMockSupabase({
    company_settings: { data: { org_number: '900101-2385' }, error: null },
    companies: { data: companyRow, error: companyError ? { message: 'connection reset' } : null },
  })
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
  return { db, log, ctx: { supabase: db.supabase as never, companyId: 'co-1', log: log as never } }
}

beforeEach(() => {
  vi.stubEnv('NEXT_PUBLIC_SELF_HOSTED', '')
  vi.stubEnv('GNUBOK_CONNECTOR_KEY', '')
})
afterEach(() => {
  vi.unstubAllEnvs()
})

describe('withOwnerSigns', () => {
  it('returns the accounts as they are on hosted, with nothing read', async () => {
    vi.stubEnv('GNUBOK_CONNECTOR_KEY', 'gnubok_ck_hosted')
    const { db, ctx } = company({ entity_type: 'enskild_firma' })
    expect(await withOwnerSigns(ctx, ACCOUNTS)).toBe(ACCOUNTS)
    expect(db.tables()).toEqual([])
  })

  it('returns them as they are on a self-hosted installation without a connector key', async () => {
    vi.stubEnv('NEXT_PUBLIC_SELF_HOSTED', 'true')
    const { db, ctx } = company({ entity_type: 'enskild_firma' })
    expect(await withOwnerSigns(ctx, ACCOUNTS)).toBe(ACCOUNTS)
    expect(db.tables()).toEqual([])
  })

  describe('on a self-hosted installation with a connector key', () => {
    beforeEach(() => {
      vi.stubEnv('NEXT_PUBLIC_SELF_HOSTED', 'true')
      vi.stubEnv('GNUBOK_CONNECTOR_KEY', 'gnubok_ck_test')
    })

    it('marks the private agreement of a company whose owner can be read, never the corporate one, and carries no number', async () => {
      const { ctx } = company({ org_number: '900101-2385', entity_type: 'enskild_firma' })
      const marked = await withOwnerSigns(ctx, ACCOUNTS)
      expect(marked).toEqual([{ ...ACCOUNTS[0], owner_signs: true }, ACCOUNTS[1]])
      expect(JSON.stringify(marked)).not.toMatch(/900101|2385/)
    })

    it('marks nothing when the owner cannot be read, so the signing asks for a number and then says what to check', async () => {
      const { ctx } = company({ org_number: '900101-2385', entity_type: 'aktiebolag' })
      expect(await withOwnerSigns(ctx, ACCOUNTS)).toEqual(ACCOUNTS)
    })

    it('marks nothing when the rows cannot be read, and says so in the log', async () => {
      const { ctx, log } = company(null, true)
      expect(await withOwnerSigns(ctx, ACCOUNTS)).toEqual(ACCOUNTS)
      expect(log.warn).toHaveBeenCalledTimes(1)
    })

    it('reads nothing for a company with only corporate agreements', async () => {
      const { db, ctx } = company({ entity_type: 'enskild_firma' })
      expect(await withOwnerSigns(ctx, [ACCOUNTS[1]!])).toEqual([ACCOUNTS[1]])
      expect(db.tables()).toEqual([])
    })
  })
})
