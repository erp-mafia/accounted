import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/entitlements/has-capability', () => ({ hasCapabilityOrThrow: vi.fn() }))

import type { SupabaseClient } from '@supabase/supabase-js'
import { hasCapabilityOrThrow } from '@/lib/entitlements/has-capability'
import { createTableMockSupabase } from '@/tests/helpers'
import { setBankFeedConnectForTests, type BankFeedConnect } from '../connect'
import { bankFeedPilot, bankFeedPilotAdmits, openBankFeedDoor, reachesUncoveredBanks, startingGrants } from '../door'

const COMPANY = '11111111-1111-4111-8111-111111111111'
const supabase = createTableMockSupabase().supabase as unknown as SupabaseClient
const entitled = vi.mocked(hasCapabilityOrThrow)
const fake = {} as BankFeedConnect

beforeEach(() => {
  entitled.mockReset()
  setBankFeedConnectForTests(fake)
  vi.stubEnv('OPENPAYMENTS_READING_COMPANY_IDS', '')
  vi.stubEnv('OPENPAYMENTS_READING_TRIALS', '')
})
afterEach(() => {
  vi.unstubAllEnvs()
  setBankFeedConnectForTests(undefined)
})

describe('bankFeedPilot', () => {
  it('is off when unset or empty, everyone on a plan with *, and exactly the listed companies otherwise', () => {
    expect(bankFeedPilot({})).toBeNull()
    expect(bankFeedPilot({ OPENPAYMENTS_READING_COMPANY_IDS: '' })).toBeNull()
    expect(bankFeedPilot({ OPENPAYMENTS_READING_COMPANY_IDS: ' , ' })).toBeNull()
    expect(bankFeedPilot({ OPENPAYMENTS_READING_COMPANY_IDS: '*' })).toBe('all')
    const listed = bankFeedPilot({ OPENPAYMENTS_READING_COMPANY_IDS: 'co-2, co-1 ,co-3' })
    expect([...(listed as Set<string>)]).toEqual(['co-2', 'co-1', 'co-3'])
  })

  it('stays off by default on a self-hosted installation that runs Enable Banking on its own credentials: its feed is never moved aside by a default', () => {
    for (const name of ['ENABLE_BANKING_APP_ID', 'ENABLE_BANKING_PRIVATE_KEY', 'ENABLE_BANKING_APP_ID_PRODUCTION', 'ENABLE_BANKING_PRIVATE_KEY_PRODUCTION']) {
      expect(bankFeedPilot({ NEXT_PUBLIC_SELF_HOSTED: 'true', [name]: 'x' }), name).toBeNull()
      expect(bankFeedPilotAdmits(COMPANY, { NEXT_PUBLIC_SELF_HOSTED: 'true', [name]: 'x' }), name).toBe('no')
    }
    // Its operator can still open the door.
    expect(bankFeedPilot({ NEXT_PUBLIC_SELF_HOSTED: 'true', ENABLE_BANKING_APP_ID: 'x', OPENPAYMENTS_READING_COMPANY_IDS: '*' })).toBe('all')
    // The process environment follows the same rule.
    vi.stubEnv('OPENPAYMENTS_READING_COMPANY_IDS', '')
    vi.stubEnv('NEXT_PUBLIC_SELF_HOSTED', 'true')
    vi.stubEnv('ENABLE_BANKING_APP_ID', 'app-id')
    expect(bankFeedPilot()).toBeNull()
    vi.stubEnv('ENABLE_BANKING_APP_ID', '')
    expect(bankFeedPilot()).toBe('all')
  })

  it('is on for every company on a self-hosted installation when unset: its connector key has no other bank feed; a list still narrows it', () => {
    const selfHosted = { NEXT_PUBLIC_SELF_HOSTED: 'true' }
    expect(bankFeedPilot(selfHosted)).toBe('all')
    expect(bankFeedPilot({ ...selfHosted, OPENPAYMENTS_READING_COMPANY_IDS: ' ' })).toBe('all')
    expect([...(bankFeedPilot({ ...selfHosted, OPENPAYMENTS_READING_COMPANY_IDS: 'co-1' }) as Set<string>)]).toEqual(['co-1'])
    // Hosted (the flag unset or anything but true) keeps the switch off until an operator opens it.
    expect(bankFeedPilot({ NEXT_PUBLIC_SELF_HOSTED: 'false' })).toBeNull()
    expect(bankFeedPilot({ NEXT_PUBLIC_SELF_HOSTED: '__NEXT_PUBLIC_SELF_HOSTED__' })).toBeNull()
    // The cron's answer follows: with the capability, which the key's grants decide.
    expect(bankFeedPilotAdmits(COMPANY, selfHosted)).toBe('with_capability')
    // And the process environment is read through the same flag.
    vi.stubEnv('OPENPAYMENTS_READING_COMPANY_IDS', '')
    vi.stubEnv('NEXT_PUBLIC_SELF_HOSTED', 'true')
    for (const name of ['ENABLE_BANKING_APP_ID', 'ENABLE_BANKING_PRIVATE_KEY', 'ENABLE_BANKING_APP_ID_PRODUCTION', 'ENABLE_BANKING_PRIVATE_KEY_PRODUCTION']) vi.stubEnv(name, '')
    expect(bankFeedPilot()).toBe('all')
    vi.stubEnv('NEXT_PUBLIC_SELF_HOSTED', '')
    expect(bankFeedPilot()).toBeNull()
  })

  it('counts the seeded trial only when OPENPAYMENTS_READING_TRIALS is exactly true', () => {
    expect(startingGrants({})).toEqual({ excludeTrial: true })
    expect(startingGrants({ OPENPAYMENTS_READING_TRIALS: 'false' })).toEqual({ excludeTrial: true })
    expect(startingGrants({ OPENPAYMENTS_READING_TRIALS: '1' })).toEqual({ excludeTrial: true })
    expect(startingGrants({ OPENPAYMENTS_READING_TRIALS: ' true ' })).toEqual({})
  })

  it('answers the cron without the plan check', () => {
    expect(bankFeedPilotAdmits(COMPANY, {})).toBe('no')
    expect(bankFeedPilotAdmits(COMPANY, { OPENPAYMENTS_READING_COMPANY_IDS: '*' })).toBe('with_capability')
    expect(bankFeedPilotAdmits(COMPANY, { OPENPAYMENTS_READING_COMPANY_IDS: COMPANY })).toBe('yes')
    expect(bankFeedPilotAdmits(COMPANY, { OPENPAYMENTS_READING_COMPANY_IDS: 'other' })).toBe('no')
  })
})

describe('openBankFeedDoor', () => {
  it('is closed without a connector key, whatever the switch says', async () => {
    setBankFeedConnectForTests(null)
    vi.stubEnv('OPENPAYMENTS_READING_COMPANY_IDS', '*')
    expect(await openBankFeedDoor({ supabase, companyId: COMPANY })).toEqual({ ok: false, reason: 'no_connector' })
    expect(entitled).not.toHaveBeenCalled()
  })

  it('is closed when the switch is unset: Enable Banking stays the feed', async () => {
    entitled.mockResolvedValue(true)
    expect(await openBankFeedDoor({ supabase, companyId: COMPANY })).toEqual({ ok: false, reason: 'not_in_pilot' })
    expect(entitled).not.toHaveBeenCalled()
  })

  it('lets exactly the listed companies in, whatever their plan', async () => {
    vi.stubEnv('OPENPAYMENTS_READING_COMPANY_IDS', `${COMPANY},other`)
    entitled.mockResolvedValue(false)
    expect(await openBankFeedDoor({ supabase, companyId: COMPANY })).toEqual({ ok: true, connect: fake })
    expect(await openBankFeedDoor({ supabase, companyId: 'stranger' })).toEqual({ ok: false, reason: 'not_in_pilot' })
    expect(entitled).not.toHaveBeenCalled()
  })

  it('with * asks for a paid grant: the seeded trial does not open it, since every consent is billed', async () => {
    vi.stubEnv('OPENPAYMENTS_READING_COMPANY_IDS', '*')
    entitled.mockResolvedValueOnce(true).mockResolvedValueOnce(false)
    expect(await openBankFeedDoor({ supabase, companyId: COMPANY })).toEqual({ ok: true, connect: fake })
    expect(await openBankFeedDoor({ supabase, companyId: COMPANY })).toEqual({ ok: false, reason: 'subscription' })
    expect(entitled).toHaveBeenCalledWith(supabase, COMPANY, 'bank_sync', { excludeTrial: true })
    expect(entitled).not.toHaveBeenCalledWith(supabase, COMPANY, 'bank_sync')
  })

  it('stays closed for a sandbox company, listed or not, and never as a matter of the plan', async () => {
    const sandbox = createTableMockSupabase({ company_settings: { data: { is_sandbox: true } } }).supabase as unknown as SupabaseClient
    vi.stubEnv('OPENPAYMENTS_READING_COMPANY_IDS', COMPANY)
    entitled.mockResolvedValue(true)
    expect(await openBankFeedDoor({ supabase: sandbox, companyId: COMPANY })).toEqual({ ok: false, reason: 'sandbox' })
    vi.stubEnv('OPENPAYMENTS_READING_COMPANY_IDS', '*')
    expect(await openBankFeedDoor({ supabase: sandbox, companyId: COMPANY })).toEqual({ ok: false, reason: 'sandbox' })
    entitled.mockResolvedValue(false)
    expect(await openBankFeedDoor({ supabase: sandbox, companyId: COMPANY })).toEqual({ ok: false, reason: 'sandbox' })
  })

  it('throws when the sandbox flag cannot be read: an answer would finish a client link for good', async () => {
    const unread = createTableMockSupabase({ company_settings: { error: { message: 'connection lost' } } }).supabase as unknown as SupabaseClient
    vi.stubEnv('OPENPAYMENTS_READING_COMPANY_IDS', COMPANY)
    await expect(openBankFeedDoor({ supabase: unread, companyId: COMPANY })).rejects.toThrow('sandbox flag')
  })

  it("throws when the company's plan cannot be read, for the same reason", async () => {
    vi.stubEnv('OPENPAYMENTS_READING_COMPANY_IDS', '*')
    entitled.mockRejectedValue(new Error('plan not read'))
    await expect(openBankFeedDoor({ supabase, companyId: COMPANY })).rejects.toThrow('plan not read')
  })

  it('with * and OPENPAYMENTS_READING_TRIALS=true lets the seeded trial in, and an expired trial gets the subscription answer', async () => {
    vi.stubEnv('OPENPAYMENTS_READING_COMPANY_IDS', '*')
    vi.stubEnv('OPENPAYMENTS_READING_TRIALS', 'true')
    entitled.mockResolvedValueOnce(true).mockResolvedValueOnce(false)
    expect(await openBankFeedDoor({ supabase, companyId: COMPANY })).toEqual({ ok: true, connect: fake })
    expect(await openBankFeedDoor({ supabase, companyId: COMPANY })).toEqual({ ok: false, reason: 'subscription' })
    expect(entitled).toHaveBeenCalledWith(supabase, COMPANY, 'bank_sync', {})
    expect(entitled).not.toHaveBeenCalledWith(supabase, COMPANY, 'bank_sync', { excludeTrial: true })
  })
})

describe('reachesUncoveredBanks', () => {
  it('is off when unset or empty and lets exactly the listed companies through to a held-back bank', () => {
    expect(reachesUncoveredBanks(COMPANY, {})).toBe(false)
    expect(reachesUncoveredBanks(COMPANY, { OPENPAYMENTS_UNCOVERED_PILOT_COMPANY_IDS: ' , ' })).toBe(false)
    expect(reachesUncoveredBanks(COMPANY, { OPENPAYMENTS_UNCOVERED_PILOT_COMPANY_IDS: `co-2, ${COMPANY} ` })).toBe(true)
    expect(reachesUncoveredBanks('co-3', { OPENPAYMENTS_UNCOVERED_PILOT_COMPANY_IDS: `co-2, ${COMPANY}` })).toBe(false)
    // Never a wildcard: the list is for proving a fix with one company, not opening a bank.
    expect(reachesUncoveredBanks(COMPANY, { OPENPAYMENTS_UNCOVERED_PILOT_COMPANY_IDS: '*' })).toBe(false)
  })
})
