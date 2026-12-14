import { describe, it, expect } from 'vitest'
import { currentSniCodes } from '../lib/sni-codes'

describe('currentSniCodes', () => {
  it('reads the SNI 2025 codes when the document lists both classifications', () => {
    // The Lens shape of a company that changed its codes after the switch:
    // the old SNI 2007 list as registered, beside the longer SNI 2025 list.
    const codes = currentSniCodes([
      { rank: 1, sni_2007Code: '62010', sni_2007Name: 'Dataprogrammering', sni_2007Section: 'J' },
      { rank: 2, sni_2007Code: '70220', sni_2007Name: 'Konsultverksamhet avseende företags organisation', sni_2007Section: 'M' },
      { rank: 2, sni_2025Code: '85510', sni_2025Name: 'Sport- och fritidsutbildning', sni_2025Section: 'Q' },
      { rank: 1, sni_2025Code: '70200', sni_2025Name: 'Konsultverksamhet avseende företags organisation', sni_2025Section: 'N' },
      { rank: 3, sni_2025Code: '62100', sni_2025Name: 'Dataprogrammering', sni_2025Section: 'K' },
    ])
    expect(codes).toEqual([
      { code: '70200', name: 'Konsultverksamhet avseende företags organisation' },
      { code: '85510', name: 'Sport- och fritidsutbildning' },
      { code: '62100', name: 'Dataprogrammering' },
    ])
  })

  it('falls back to the SNI 2007 codes when the document has no SNI 2025 entry', () => {
    const codes = currentSniCodes([
      { rank: 2, sni_2007Code: '70220', sni_2007Name: 'Konsultverksamhet avseende företags organisation' },
      { rank: 1, sni_2007Code: '62010', sni_2007Name: 'Dataprogrammering' },
    ])
    expect(codes).toEqual([
      { code: '62010', name: 'Dataprogrammering' },
      { code: '70220', name: 'Konsultverksamhet avseende företags organisation' },
    ])
  })

  it('answers an empty list when the document carries no codes', () => {
    expect(currentSniCodes(undefined)).toEqual([])
    expect(currentSniCodes([])).toEqual([])
    expect(currentSniCodes([{ rank: 1 }])).toEqual([])
  })

  it('skips entries without a code, lists a code once and puts unranked entries last', () => {
    const codes = currentSniCodes([
      { sni_2025Code: '96230', sni_2025Name: 'Dagspa, bastu och ångbastu' },
      { rank: 1, sni_2025Code: '' },
      { rank: 2, sni_2025Code: '90200', sni_2025Name: 'Scenkonst' },
      { rank: 1, sni_2025Code: '86950', sni_2025Name: 'Fysioterapeutisk verksamhet' },
      { rank: 3, sni_2025Code: '90200', sni_2025Name: 'Scenkonst' },
    ])
    expect(codes).toEqual([
      { code: '86950', name: 'Fysioterapeutisk verksamhet' },
      { code: '90200', name: 'Scenkonst' },
      { code: '96230', name: 'Dagspa, bastu och ångbastu' },
    ])
  })
})
