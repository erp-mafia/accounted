/**
 * The kontrolluppgifter each legal form may owe that Accounted does not
 * make, each with Skatteverket's sentence on when (sources: Skatteverket's
 * KU70, KU28, KU25/KU20, KU31 and KU32 pages, read 2026-12-09).
 */
import { describe, expect, it } from 'vitest'
import { kontrolluppgifterOutsideAccounted } from '../kontrolluppgifter-outside-accounted'

const kus = (form: Parameters<typeof kontrolluppgifterOutsideAccounted>[0]) => kontrolluppgifterOutsideAccounted(form).map((e) => e.ku)

describe('kontrolluppgifterOutsideAccounted', () => {
  it('names for an aktiebolag the KU types Accounted does not make: KU70, KU28, KU25 and KU32', () => {
    expect(kus('aktiebolag')).toEqual(['KU70', 'KU28', 'KU25', 'KU32'])
  })

  it('names KU31 and KU20 for an ekonomisk förening, whose utdelning and ränta Accounted does not report', () => {
    expect(kus('ekonomisk_forening')).toEqual(['KU31', 'KU20', 'KU70', 'KU28', 'KU25', 'KU32'])
  })

  it('names only KU70 for an enskild firma: it gives no KU25 and no KU20 (SFL 17 kap. 3 §)', () => {
    expect(kus('enskild_firma')).toEqual(['KU70'])
  })

  it('names nothing without a legal form', () => {
    expect(kus(null)).toEqual([])
  })

  it("quotes Skatteverket's sentence for each", () => {
    const byKu = new Map(kontrolluppgifterOutsideAccounted('ekonomisk_forening').map((e) => [e.ku, e.trigger]))
    expect(byKu.get('KU31')).toContain('samt även för utdelning från ekonomiska föreningar')
    expect(byKu.get('KU28')).toContain('som uppfyller villkoren för investeraravdrag ska lämna kontrolluppgift om investeraravdrag (KU28)')
    expect(byKu.get('KU25')).toContain('Andra juridiska personer än dödsbon ska lämna kontrolluppgift om de mottagit ränta.')
    expect(byKu.get('KU70')).toContain('royalty eller liknande ersättning har betalats till en enskild näringsidkare eller juridisk person')
  })
})
