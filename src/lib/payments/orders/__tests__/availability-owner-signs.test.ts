/**
 * Which accounts a signing names the owner for (withOwnerSigns in
 * ../availability.ts): on a self-hosted installation that pays through a
 * connector key, a private agreement of a company whose number is a person's
 * carries owner_must_sign, and owner_signs as well only where the server is
 * sure of the owner's twelve digits without anything typed. Nowhere else is
 * anything read or marked.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ onFile: vi.fn() }))
vi.mock('@/lib/auth/bankid-signer', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/bankid-signer')>()),
  signerPersonalNumberOnFile: (...a: unknown[]) => mocks.onFile(...a),
}))

import { createTableMockSupabase } from '@/tests/helpers'
import { withOwnerSigns } from '../availability'
import type { PayableAccount } from '../payment-accounts'

// Spellings of Skatteverket's published test identity 199001012385.
const OWNER = '199001012385'
const STORED_TEN = '900101-2385'
const STORED_TWELVE = '19900101-2385'
/** The ten digits of Skatteverket's 2012 test identity: with 19 before them, a century typo that still names a living person. */
const BORN_2012_TEN = '121212-1212'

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

function company(orgNumber: string | null, settingsError = false) {
  const db = createTableMockSupabase({
    company_settings: { data: { org_number: orgNumber }, error: settingsError ? { message: 'connection reset' } : null },
    companies: { data: { org_number: orgNumber }, error: null },
  })
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
  return { db, log, ctx: { supabase: db.supabase as never, companyId: 'co-1', userId: 'user-1', log: log as never } }
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.onFile.mockResolvedValue(null)
  vi.stubEnv('NEXT_PUBLIC_SELF_HOSTED', '')
  vi.stubEnv('GNUBOK_CONNECTOR_KEY', '')
})
afterEach(() => {
  vi.unstubAllEnvs()
})

describe('withOwnerSigns', () => {
  it('returns the accounts as they are on hosted, with nothing read', async () => {
    vi.stubEnv('GNUBOK_CONNECTOR_KEY', 'gnubok_ck_hosted')
    const { db, ctx } = company(STORED_TWELVE)
    expect(await withOwnerSigns(ctx, ACCOUNTS)).toBe(ACCOUNTS)
    expect(db.tables()).toEqual([])
    expect(mocks.onFile).not.toHaveBeenCalled()
  })

  it('returns them as they are on a self-hosted installation without a connector key', async () => {
    vi.stubEnv('NEXT_PUBLIC_SELF_HOSTED', 'true')
    const { db, ctx } = company(STORED_TWELVE)
    expect(await withOwnerSigns(ctx, ACCOUNTS)).toBe(ACCOUNTS)
    expect(db.tables()).toEqual([])
  })

  describe('on a self-hosted installation with a connector key', () => {
    beforeEach(() => {
      vi.stubEnv('NEXT_PUBLIC_SELF_HOSTED', 'true')
      vi.stubEnv('GNUBOK_CONNECTOR_KEY', 'gnubok_ck_test')
    })

    it('asks for no number where the person\'s own number on file is the owner\'s, never on the corporate account, and carries no number', async () => {
      mocks.onFile.mockResolvedValue(OWNER)
      const marked = await withOwnerSigns(company(STORED_TEN).ctx, ACCOUNTS)
      expect(marked).toEqual([{ ...ACCOUNTS[0], owner_must_sign: true, owner_signs: true }, ACCOUNTS[1]])
      expect(JSON.stringify(marked)).not.toMatch(/900101|2385/)
    })

    it('asks for the number even where the stored number states a century a living person can have: a century typo can too', async () => {
      // An owner born 2012 whose number is stored with 19 would otherwise never be asked.
      for (const onFile of [null, '198406012388']) {
        mocks.onFile.mockResolvedValue(onFile)
        for (const stored of [STORED_TWELVE, OWNER, `19${BORN_2012_TEN}`]) {
          expect(await withOwnerSigns(company(stored).ctx, ACCOUNTS)).toEqual([{ ...ACCOUNTS[0], owner_must_sign: true }, ACCOUNTS[1]])
        }
      }
    })

    it('asks for the owner\'s number where the server is not sure of it, and says whose BankID it takes', async () => {
      for (const stored of [STORED_TEN, `20${STORED_TEN}`, `${STORED_TEN.slice(0, 6)}+${STORED_TEN.slice(7)}`]) {
        mocks.onFile.mockResolvedValue('198406012388')
        expect(await withOwnerSigns(company(stored).ctx, ACCOUNTS)).toEqual([{ ...ACCOUNTS[0], owner_must_sign: true }, ACCOUNTS[1]])
      }
    })

    it('marks nothing for a company whose number is no person\'s', async () => {
      expect(await withOwnerSigns(company('559538-6219').ctx, ACCOUNTS)).toEqual(ACCOUNTS)
    })

    it('marks nothing when the number cannot be read, and says so in the log', async () => {
      const { ctx, log } = company(STORED_TWELVE, true)
      expect(await withOwnerSigns(ctx, ACCOUNTS)).toEqual(ACCOUNTS)
      expect(log.warn).toHaveBeenCalledTimes(1)
    })

    it('reads nothing for a company with only corporate agreements', async () => {
      const { db, ctx } = company(STORED_TWELVE)
      expect(await withOwnerSigns(ctx, [ACCOUNTS[1]!])).toEqual([ACCOUNTS[1]])
      expect(db.tables()).toEqual([])
    })
  })
})
