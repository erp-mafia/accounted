import { afterEach, describe, expect, it, vi } from 'vitest'
import { textOf } from '@/tests/drawn'
import { renderHook } from '@/tests/render-hook'

vi.mock('next-intl', () => ({ useTranslations: () => (key: string) => key }))
vi.mock('@/lib/reference-data/hooks', () => {
  const accounts: never[] = []
  const cashAccounts = [{ kind: 'card', ledger_account: '2896' }]
  return { useAccounts: () => ({ accounts }), useCashAccounts: () => ({ cashAccounts, isLoading: false }) }
})
vi.mock('@/lib/hooks/use-bas-catalog', () => ({ useBasCatalog: () => ({ catalog: [] }) }))

import { ClaimantLiabilityField, useClaimantLiability } from '../ClaimantLiabilityField'

const claims = [
  { employee_id: null, claimant_name: 'Robin Ek', liability_account: '2895', created_at: '2026-12-01T00:00:00Z' },
  { employee_id: 'emp-1', claimant_name: 'Anna Ek', liability_account: '2820', created_at: '2026-12-01T00:00:00Z' },
]
const owner = (claimant_name: string) => ({ formAccount: '2893', claimant: { employee_id: null, claimant_name }, claims })

afterEach(() => vi.unstubAllGlobals())

describe('the account picked for an utlägg', () => {
  it('stays when the name is filled in or spelled right after it', async () => {
    const form = await renderHook(useClaimantLiability, owner('Ägare'))
    await form.act(() => form.current.pick('2894'))
    for (const name of ['K', 'Kim Brg', 'Kim Berg']) {
      await form.render(owner(name))
      expect(form.current).toMatchObject({ account: '2894', valid: true, learned: false })
    }
    await form.unmount()
  })

  it('gives way to a person with earlier claims, and to an employee', async () => {
    const form = await renderHook(useClaimantLiability, owner('Kim Berg'))
    await form.act(() => form.current.pick('2894'))
    await form.render(owner('robin ek '))
    expect(form.current).toMatchObject({ account: '2895', learned: true })
    await form.render({ formAccount: '2820', claimant: { employee_id: 'emp-2', claimant_name: '' }, claims })
    expect(form.current.account).toBe('2820')
    await form.unmount()
  })

  it('made for one employee is never taken over by another, or by a typed name', async () => {
    const employee = (employee_id: string) => ({ formAccount: '2820', claimant: { employee_id, claimant_name: '' }, claims })
    const form = await renderHook(useClaimantLiability, employee('emp-1'))
    await form.act(() => form.current.pick('2894'))
    await form.render(employee('emp-2'))
    expect(form.current.account).toBe('2820')
    await form.render(owner('Kim Berg') as never)
    expect(form.current.account).toBe('2893')
    await form.unmount()
  })

  it("a company card's account, typed in, is refused in the field as the server refuses it", async () => {
    const form = await renderHook(useClaimantLiability, owner('Kim Berg'))
    const field = () => renderHook(ClaimantLiabilityField, { liability: form.current, personName: 'Kim Berg', id: 'liability' })
    await form.act(() => form.current.pick('2894'))
    expect(form.current.valid).toBe(true)
    expect(textOf((await field()).current)).not.toContain('expense_liability_account_invalid')
    await form.act(() => form.current.pick('2896'))
    expect(form.current.valid).toBe(false)
    expect(textOf((await field()).current)).toContain('expense_liability_account_invalid')
    await form.unmount()
  })
})
