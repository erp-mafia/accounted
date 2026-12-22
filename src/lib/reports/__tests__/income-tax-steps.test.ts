import { describe, expect, it } from 'vitest'
import { checkStepDone, incomeTaxLandingStep, ink2CheckItems, ink3CheckItems, type IncomeTaxCheckItems } from '../income-tax-steps'
import { confirmedFigureWarnings, type Ink2ConfirmedFigure } from '../ink2/confirmed-figures'

const figure = (overrides: Partial<Ink2ConfirmedFigure> = {}): Ink2ConfirmedFigure => ({
  code: '8022',
  blankett: 'INK2S',
  ruta: '4.21',
  label: 'Pensionskostnader',
  guidance: 'Ange pensionskostnaderna.',
  proposal: 12_000,
  accounts: ['7410'],
  assets: [],
  withoutPlan: [],
  confirmed: null,
  ...overrides,
})

const nothing: IncomeTaxCheckItems = { toFix: [], toConfirm: 0, warnings: [], passed: [] }

describe('what Kontrollera holds', () => {
  it('puts what stops the file first, and says each warning once', () => {
    const waiting = figure()
    const [saidByRow] = confirmedFigureWarnings([waiting])
    const items = ink2CheckItems({
      sruBlockers: ['Balansräkningen balanserar inte.'],
      warnings: ['Balansräkningen balanserar inte.', saidByRow, 'Företaget har lämnat koncernbidrag.'],
      confirmedFigures: [waiting, figure({ code: '1581', ruta: '1.16', proposal: null }), figure({ code: '8020', ruta: '4.17', confirmed: 5_000 })],
      passedChecks: ['result', 'accounts'],
    })
    expect(items).toEqual({
      toFix: ['Balansräkningen balanserar inte.'],
      // A figure that waits says so in its own row; one the books give no
      // amount for (1.16 gåva) and one confirmed already wait for nothing.
      toConfirm: 1,
      warnings: ['Företaget har lämnat koncernbidrag.'],
      passed: ['result', 'accounts'],
    })
  })

  it('says no INK2 check passed where the declaration does not say', () => {
    expect(ink2CheckItems({ sruBlockers: [], warnings: [], confirmedFigures: [] }).passed).toEqual([])
  })

  it('counts no figure at zero that leaves nothing out', () => {
    expect(ink2CheckItems({ sruBlockers: [], warnings: [], confirmedFigures: [figure({ proposal: 0 })] }).toConfirm).toBe(0)
    expect(ink2CheckItems({ sruBlockers: [], warnings: [], confirmedFigures: [figure({ proposal: 0, withoutPlan: ['Bil'] })] }).toConfirm).toBe(1)
  })

  it('reads an INK3 the same way, without figures to confirm', () => {
    expect(ink3CheckItems({ blockers: ['Ange om föreningen är allmännyttig.'], warnings: ['Ange om föreningen är allmännyttig.', 'Konto 3990 saknar behandling.'] })).toEqual({
      toFix: ['Ange om föreningen är allmännyttig.'],
      toConfirm: 0,
      warnings: ['Konto 3990 saknar behandling.'],
      passed: [],
    })
  })

  it('says an INK3 lacks nothing once nothing stops it, warnings or not', () => {
    expect(ink3CheckItems({ blockers: [], warnings: ['Konto 3990 saknar behandling.'] }).passed).toEqual(['complete'])
  })

  it('is done when nothing stops the return or waits for the person: a warning is only read', () => {
    expect(checkStepDone(nothing)).toBe(true)
    expect(checkStepDone({ ...nothing, warnings: ['Läs detta.'] })).toBe(true)
    expect(checkStepDone({ ...nothing, toFix: ['x'] })).toBe(false)
    expect(checkStepDone({ ...nothing, toConfirm: 1 })).toBe(false)
  })
})

describe('the step the page opens on', () => {
  it('opens on Lämna in straight back from BankID, and once Skatteverket has the return', () => {
    const toFix = { ...nothing, toFix: ['x'] }
    expect(incomeTaxLandingStep({ cameBack: true, atSkatteverket: false, check: toFix })).toBe(3)
    expect(incomeTaxLandingStep({ cameBack: false, atSkatteverket: true, check: toFix })).toBe(3)
  })

  it('opens on Kontrollera while it holds anything, else on Granska', () => {
    const at = (check: IncomeTaxCheckItems) => incomeTaxLandingStep({ cameBack: false, atSkatteverket: false, check })
    expect(at({ ...nothing, toFix: ['x'] })).toBe(1)
    expect(at({ ...nothing, toConfirm: 2 })).toBe(1)
    expect(at({ ...nothing, warnings: ['x'] })).toBe(1)
    expect(at(nothing)).toBe(2)
  })
})
