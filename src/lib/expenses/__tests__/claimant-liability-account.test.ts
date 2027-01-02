import { beforeEach, describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { readClaimantLiabilityAccount } from '../claimant-liability-account'
import { claimantLiabilityAccount, mayOweClaimantOn } from '../payer'

const claimOf = (claimant_name: string, liability_account: string, created_at: string, employee_id: string | null = null) => ({
  employee_id,
  claimant_name,
  liability_account,
  created_at,
})

describe('mayOweClaimantOn', () => {
  it.each([
    ['2894', '2893', true],
    ['2891', '2890', true],
    ['2894', '2820', true],
    ['2018', '2018', true],
    ['2893', '2018', false],
    ['2018', '2893', false],
    ['2440', '2893', false],
    ['289', '2893', false],
    ['28940', '2893', false],
    ['2898', '2893', false],
  ])('%s for a person whose kind is booked on %s: %s', (account, formAccount, allowed) => {
    expect(mayOweClaimantOn(account, formAccount)).toBe(allowed)
  })
})

describe('claimantLiabilityAccount', () => {
  const kim = { employee_id: null, claimant_name: 'Kim Berg' }

  it("is the account of the person's latest claim, not of the newest claim in the list", () => {
    const claims = [
      claimOf('Robin Ek', '2895', '2026-12-03T00:00:00Z'),
      claimOf('Kim Berg', '2893', '2026-12-01T00:00:00Z'),
      claimOf(' kim berg', '2894', '2026-12-02T00:00:00Z'),
    ]
    expect(claimantLiabilityAccount({ formAccount: '2893', claimant: kim, claims })).toBe('2894')
    expect(claimantLiabilityAccount({ formAccount: '2893', claimant: { ...kim, claimant_name: 'Robin Ek' }, claims })).toBe('2895')
  })

  it('goes back to the usual account once the latest claim is on it again', () => {
    const claims = [claimOf('Kim Berg', '2894', '2026-12-01T00:00:00Z'), claimOf('Kim Berg', '2893', '2026-12-02T00:00:00Z')]
    expect(claimantLiabilityAccount({ formAccount: '2893', claimant: kim, claims })).toBe('2893')
  })

  it('keeps an employee and an owner of the same name apart', () => {
    const claims = [claimOf('Kim Berg', '2894', '2026-12-01T00:00:00Z', 'emp-1')]
    expect(claimantLiabilityAccount({ formAccount: '2893', claimant: kim, claims })).toBe('2893')
    expect(claimantLiabilityAccount({ formAccount: '2820', claimant: { ...kim, employee_id: 'emp-1' }, claims })).toBe('2894')
  })

  it("is the form's account for a first claim, an account closed in the chart, and an enskild firma owner", () => {
    const claims = [claimOf('Kim Berg', '2894', '2026-12-01T00:00:00Z')]
    expect(claimantLiabilityAccount({ formAccount: '2893', claimant: kim, claims: [] })).toBe('2893')
    expect(claimantLiabilityAccount({ formAccount: '2893', claimant: kim, claims, chart: new Set(['1930', '2893']) })).toBe('2893')
    expect(claimantLiabilityAccount({ formAccount: '2893', claimant: kim, claims, chart: new Set() })).toBe('2894')
    expect(claimantLiabilityAccount({ formAccount: '2018', claimant: kim, claims })).toBe('2018')
  })

  it("is the form's account once a company card books on the one from last time", () => {
    const claims = [claimOf('Kim Berg', '2894', '2026-12-01T00:00:00Z')]
    expect(claimantLiabilityAccount({ formAccount: '2893', claimant: kim, claims, cards: new Set(['2894']) })).toBe('2893')
    expect(claimantLiabilityAccount({ formAccount: '2893', claimant: kim, claims, cards: new Set(['2899']) })).toBe('2894')
  })
})

describe('readClaimantLiabilityAccount', () => {
  const { supabase, enqueue, reset, findCall } = createQueuedMockSupabase()
  const sb = supabase as unknown as SupabaseClient
  beforeEach(() => reset())

  it('reads an owner by name among the claims without an employee, and checks that the account is open', async () => {
    enqueue({ data: [claimOf('Kim_Berg', '2894', '2026-12-01T00:00:00Z')] })
    enqueue({ data: [{ account_number: '2894' }] })
    expect(await readClaimantLiabilityAccount(sb, 'company-1', { employee_id: null, claimant_name: 'Kim_Berg ' }, '2893')).toBe('2894')
    expect(findCall('expense_claims', 'eq')).toEqual(['company_id', 'company-1'])
    expect(findCall('expense_claims', 'is')).toEqual(['employee_id', null])
    expect(findCall('expense_claims', 'ilike')).toEqual(['claimant_name', 'Kim\\_Berg'])
  })

  it('does not take a row the pattern let through for another person', async () => {
    enqueue({ data: [claimOf('Kim Bergström', '2895', '2026-12-01T00:00:00Z')] })
    expect(await readClaimantLiabilityAccount(sb, 'company-1', { employee_id: null, claimant_name: 'Kim*' }, '2893')).toBe('2893')
  })

  it('is the usual account when the one from last time is not active in the chart', async () => {
    enqueue({ data: [claimOf('Anna', '2894', '2026-12-01T00:00:00Z', 'emp-1')] })
    enqueue({ data: [] })
    expect(await readClaimantLiabilityAccount(sb, 'company-1', { employee_id: 'emp-1', claimant_name: 'Anna' }, '2820')).toBe('2820')
  })

  it('is the usual account when a company card has been put on the one from last time', async () => {
    enqueue({ data: [claimOf('Anna', '2894', '2026-12-01T00:00:00Z', 'emp-1')] })
    enqueue({ data: [{ account_number: '2894' }] })
    enqueue({ data: { id: 'card-1', currency: 'SEK', enabled: true, name: 'Kort' } })
    expect(await readClaimantLiabilityAccount(sb, 'company-1', { employee_id: 'emp-1', claimant_name: 'Anna' }, '2820')).toBe('2820')
  })

  it('reads nothing for an enskild firma owner', async () => {
    expect(await readClaimantLiabilityAccount(sb, 'company-1', { employee_id: null, claimant_name: 'Kim' }, '2018')).toBe('2018')
    expect(findCall('expense_claims', 'select')).toBeUndefined()
  })

  it('throws when the claims or the chart cannot be read', async () => {
    enqueue({ data: null, error: { message: 'boom' } })
    await expect(readClaimantLiabilityAccount(sb, 'company-1', { employee_id: 'emp-1', claimant_name: 'Anna' }, '2820')).rejects.toThrow()
    reset()
    enqueue({ data: [claimOf('Anna', '2894', '2026-12-01T00:00:00Z', 'emp-1')] })
    enqueue({ data: null, error: { message: 'boom' } })
    await expect(readClaimantLiabilityAccount(sb, 'company-1', { employee_id: 'emp-1', claimant_name: 'Anna' }, '2820')).rejects.toMatchObject({ message: 'boom' })
  })
})
