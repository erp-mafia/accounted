import { describe, expect, it } from 'vitest'
import { uncarriedBalanceMessage } from '../uncarried-balance'

const row = (account: string, balance: number, name = `Konto ${account}`) => ({
  account_number: account,
  account_name: name,
  account_class: Number(account[0]),
  closing_debit: Math.max(balance, 0),
  closing_credit: Math.max(-balance, 0),
})

/** The sentence with the non-breaking spaces of a formatted amount as plain ones. */
const message = (rows: Parameters<typeof uncarriedBalanceMessage>[0]) =>
  uncarriedBalanceMessage(rows)?.replace(/\s/g, ' ') ?? null

describe('uncarriedBalanceMessage', () => {
  it('says nothing for books without class 9', () => {
    expect(message([row('1930', 1000), row('3001', -1000)])).toBeNull()
    expect(message([])).toBeNull()
  })

  it('says nothing when class 9 is booked against class 9', () => {
    expect(message([row('1930', 1000), row('3001', -1000), row('9110', 400), row('9190', -400)])).toBeNull()
    // 0,10 + 0,20 - 0,30 is not 0 in binary.
    expect(message([row('9110', 0.1), row('9120', 0.2), row('9190', -0.3)])).toBeNull()
  })

  it('names the one account and the amount to book back', () => {
    const text = message([row('1930', -250.5), row('9110', 250.5, 'Fördelad tid')])

    expect(text).toContain('Konto 9110 Fördelad tid (250,50 kr) ligger utanför klass 1-8 och är inte noll.')
    expect(text).toContain('nästa års ingående balans går inte ihop')
    expect(text).toContain('Bokför om 250,50 kr till det konto i klass 1-8')
  })

  it('names every account and what they are together, leaving out those at zero', () => {
    const text = message([row('9110', 400), row('9120', 0), row('9190', -650)])

    expect(text).toMatch(/^Kontona 9110 Konto 9110 \(400,00 kr\), 9190 Konto 9190 \([-−]650,00 kr\) ligger/)
    expect(text).toMatch(/är tillsammans [-−]250,00 kr, inte noll/)
    expect(text).toContain('Bokför om 250,00 kr')
    expect(text).not.toContain('9120')
  })

  it('counts the accounts past the eighth instead of naming them', () => {
    const text = message(Array.from({ length: 10 }, (_, i) => row(`91${10 + i}`, 10)))

    expect(text).toContain('9117 Konto 9117 (10,00 kr) och 2 konton till ligger')
    expect(text).not.toContain('9118')
    expect(text).toContain('är tillsammans 100,00 kr')
  })
})
