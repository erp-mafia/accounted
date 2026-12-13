import { describe, it, expect, beforeEach } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createTableMockSupabase } from '@/tests/helpers'
import { countsAsFriskvard, friskvardAfter, friskvardSentences, mayCountNextYear } from '../friskvard-allowance'
import { readFriskvardAllowance } from '../friskvard-allowance-read'

const plain = (text: string) => text.replace(/\s/g, ' ')

describe('countsAsFriskvard', () => {
  it('counts an employee on 7699 only', () => {
    expect(countsAsFriskvard('7699', 'emp-1')).toBe(true)
    expect(countsAsFriskvard('7690', 'emp-1')).toBe(false)
    expect(countsAsFriskvard('7699', null)).toBe(false)
    expect(countsAsFriskvard('7699', '')).toBe(false)
  })
})

describe('friskvardAfter', () => {
  const allowance = { year: 2026, limit_sek: 5000, used_sek: 3200 }

  it('adds the receipt to what is registered', () => {
    expect(friskvardAfter(allowance, 500)).toEqual({
      year: 2026,
      limit_sek: 5000,
      used_before_sek: 3200,
      used_after_sek: 3700,
      over_limit: false,
    })
  })

  it('is within the limit at exactly 5 000 kr and over it one öre above', () => {
    expect(friskvardAfter(allowance, 1800).over_limit).toBe(false)
    expect(friskvardAfter(allowance, 1800.01).over_limit).toBe(true)
  })
})

describe('friskvardSentences', () => {
  it('says what is used, and nothing about tax, within the limit', () => {
    const after = friskvardAfter({ year: 2026, limit_sek: 5000, used_sek: 3200 }, 500)
    const { sv, en } = friskvardSentences(after, 'Anna Svensson', '2026-12-01')
    expect(plain(sv)).toBe(
      'Friskvård 2026: med det här utlägget har Anna Svensson utlägg på 7699 för 3 700 kr. Skattefritt upp till 5 000 kr per år.',
    )
    expect(plain(en)).toContain('3 700 kr on 7699. Tax-free up to 5 000 kr a year.')
  })

  it('says over the limit that the whole amount is taxable, not only the excess', () => {
    const after = friskvardAfter({ year: 2026, limit_sek: 5000, used_sek: 4800 }, 600)
    const { sv, en } = friskvardSentences(after, 'Anna Svensson', '2026-06-15')
    expect(plain(sv)).toContain('för 5 400 kr')
    expect(sv).toContain('är hela beloppet skattepliktigt för den anställda, inte bara det som är över')
    expect(sv).not.toContain('nästa års bidrag')
    expect(en).toContain('the whole amount is taxable for the employee')
  })

  it('adds for a November or December receipt that the next year can carry it', () => {
    const after = friskvardAfter({ year: 2026, limit_sek: 5000, used_sek: 4800 }, 600)
    expect(friskvardSentences(after, 'Anna', '2026-11-01').sv).toContain('nästa års bidrag')
    expect(mayCountNextYear('2026-10-31')).toBe(false)
    expect(mayCountNextYear('2026-12-31')).toBe(true)
  })
})

describe('readFriskvardAllowance', () => {
  const { supabase, setTable, findCalls, reset } = createTableMockSupabase()
  const read = () =>
    readFriskvardAllowance(supabase as unknown as SupabaseClient, 'company-1', { employeeId: 'emp-1', year: 2026 })

  beforeEach(() => reset())

  it("sums the employee's own utlägg on 7699 dated in the year against the year's limit", async () => {
    setTable('salary_payroll_config', { data: { config_year: 2026, friskvard_cap: 5000 } })
    setTable('expense_claims', { data: [{ id: 'a', amount_sek: 1200.1 }, { id: 'b', amount_sek: '2000.2' }] })

    expect(await read()).toEqual({ year: 2026, limit_sek: 5000, used_sek: 3200.3 })
    expect(findCalls('salary_payroll_config', 'eq')).toEqual([['config_year', 2026]])
    expect(findCalls('expense_claims', 'eq')).toEqual([
      ['company_id', 'company-1'],
      ['employee_id', 'emp-1'],
      ['expense_account', '7699'],
    ])
    expect(findCalls('expense_claims', 'gte')).toEqual([['expense_date', '2026-01-01']])
    expect(findCalls('expense_claims', 'lte')).toEqual([['expense_date', '2026-12-31']])
  })

  it('states no limit for a year whose figures are not loaded', async () => {
    setTable('salary_payroll_config', { data: null })
    expect(await read()).toBeNull()
  })

  it('throws when the claims cannot be read, instead of answering nothing used', async () => {
    setTable('salary_payroll_config', { data: { config_year: 2026, friskvard_cap: 5000 } })
    setTable('expense_claims', { data: null, error: { message: 'connection lost' } })
    await expect(read()).rejects.toThrow()
  })
})
