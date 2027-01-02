import { describe, expect, it } from 'vitest'
import { standingRowChanges, standingRowChangesWarning, type ComparedRow } from '../correction-standing-rows'

const row = (item_type: string, description: string, amount: number, from: Partial<ComparedRow> = {}): ComparedRow => ({ item_type, description, amount, ...from })
const volvo = (amount: number, id = 'volvo') => row('benefit_car', 'Volvo', amount, { source_benefit_id: id })
const gym = (amount: number) => row('net_deduction_other', 'Gym', amount, { source_recurring_line_id: 'gym' })

describe('standingRowChanges', () => {
  it('names what the correction pays less, more or none of', () => {
    expect(standingRowChanges([volvo(5000), gym(-300)], [volvo(5200)])).toEqual([
      { descriptions: ['Volvo'], corrected: 5000, correction: 5200 },
      { descriptions: ['Gym'], corrected: -300, correction: 0 },
    ])
    expect(standingRowChanges([], [volvo(5000)])).toEqual([{ descriptions: ['Volvo'], corrected: 0, correction: 5000 }])
  })

  it('goes by the amount and not by which row it is', () => {
    expect(standingRowChanges([volvo(5000)], [volvo(5000, 'added again')])).toEqual([])
    const saab = row('benefit_car', 'Saab', 4000, { source_benefit_id: 'saab' })
    expect(standingRowChanges([volvo(5000)], [volvo(1000), saab])).toEqual([])
    expect(standingRowChanges([volvo(5000)], [saab])).toEqual([{ descriptions: ['Volvo', 'Saab'], corrected: 5000, correction: 4000 }])
  })

  it('leaves a row a person entered on the payslip to them', () => {
    const entered = (amount: number) => row('benefit_car', 'Volvo', amount)
    expect(standingRowChanges([volvo(5000)], [entered(5000)])).toEqual([])
    expect(standingRowChanges([volvo(5000)], [volvo(5000), entered(-1000)])).toEqual([])
    expect(standingRowChanges([volvo(5000), entered(500)], [entered(500)])).toEqual([{ descriptions: ['Volvo'], corrected: 5500, correction: 500 }])
  })

  it('does not count what comes from a pay input, and says nothing of a text', () => {
    const bonus = (amount: number, from: Partial<ComparedRow>) => row('bonus', 'Bonus', amount, from)
    const standing = bonus(1000, { source_recurring_line_id: 'bonus' })
    expect(standingRowChanges([standing, bonus(700, { source_pay_input_id: 'input' })], [])).toEqual([{ descriptions: ['Bonus'], corrected: 1000, correction: 0 }])
    expect(standingRowChanges([row('text', 'Varav tillägg', 0, { source_recurring_line_id: 'text' })], [])).toEqual([])
  })
})

it('the warning names the employee and both amounts in both languages, and is null without any', () => {
  const warning = standingRowChangesWarning([{ employee: 'Ada Testsson', descriptions: ['Volvo', 'Saab'], corrected: 5000, correction: 4000 }])!
  expect(warning.sv.replace(/\s/g, ' ')).toContain('Ada Testsson ("Volvo", "Saab": 5 000 kr, i rättelsen 4 000 kr)')
  expect(warning.en.replace(/\s/g, ' ')).toContain('Ada Testsson ("Volvo", "Saab": 5 000 kr, in the correction 4 000 kr)')
  expect(standingRowChangesWarning([])).toBeNull()
})
