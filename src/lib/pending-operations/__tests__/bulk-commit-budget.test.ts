import { describe, it, expect } from 'vitest'
import { createStartBudget } from '../bulk-commit-budget'

describe('createStartBudget', () => {
  it('lets proposals start until the budget is spent, then none', () => {
    let clock = 1_000
    const budget = createStartBudget(10_000, () => clock)

    expect(budget.tryStart()).toBe(true)
    clock += 6_000
    expect(budget.tryStart()).toBe(true)
    clock += 3_999
    expect(budget.tryStart()).toBe(true)
    clock += 1
    expect(budget.tryStart()).toBe(false)
    expect(budget.tryStart()).toBe(false)
  })

  it('always starts the first proposal, however late, so every request moves the batch forward', () => {
    let clock = 0
    const budget = createStartBudget(10_000, () => clock)
    clock = 60_000

    expect(budget.tryStart()).toBe(true)
    expect(budget.tryStart()).toBe(false)
  })
})
