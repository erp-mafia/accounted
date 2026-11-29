/**
 * The fold every staging door stores its proposal with (../staged-advisories.ts):
 * the advisories in compliance_warning, the filed periods as data beside it.
 */
import { describe, expect, it } from 'vitest'
import { withStagedAdvisories } from '../staged-advisories'

const Q3 = { tax_period: '2026-Q3', period_start: '2026-07-01', period_end: '2026-09-30', filed_on: '2026-11-11', rutor_change: { ruta48: 100 } }
const NOTE = 'Momsdeklarationen för 2026-Q3 är redan inlämnad (2026-11-11), och bokningen ändrar underlaget för den.'

describe('withStagedAdvisories', () => {
  it('puts the tool\'s advisory first and the filed-momsperiod note after it, with the periods as data', () => {
    const folded = withStagedAdvisories({ total: 500 }, 'Fakturan anger ett annat konto.', { text: NOTE, periods: [Q3] })

    expect(folded.complianceNote).toBe(`Fakturan anger ett annat konto. ${NOTE}`)
    expect(folded.preview).toEqual({ total: 500, compliance_warning: `Fakturan anger ett annat konto. ${NOTE}`, filed_vat_periods: [Q3] })
  })

  it('stores the note alone when the tool advised nothing', () => {
    expect(withStagedAdvisories({}, undefined, { text: NOTE, periods: [Q3] }).preview).toEqual({
      compliance_warning: NOTE,
      filed_vat_periods: [Q3],
    })
  })

  it('leaves a preview without advisories as it was: no empty warning, no periods', () => {
    const folded = withStagedAdvisories({ total: 500 }, undefined, null)

    expect(folded.complianceNote).toBe('')
    expect(folded.preview).toEqual({ total: 500 })
  })

  it('stores the tool\'s advisory without periods when no filed declaration is touched', () => {
    expect(withStagedAdvisories({}, 'Förenklad faktura.', null).preview).toEqual({ compliance_warning: 'Förenklad faktura.' })
  })
})
