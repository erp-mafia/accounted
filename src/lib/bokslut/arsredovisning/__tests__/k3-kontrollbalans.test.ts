import { describe, expect, it } from 'vitest'
import { DISCLOSURE_REQUIREMENTS } from '../disclosures'
import { KONTROLLBALANS_CONCEPT, printsFixedKontrollbalansSentence } from '../k3-kontrollbalans'

describe('printsFixedKontrollbalansSentence', () => {
  const ownText = { concept: KONTROLLBALANS_CONCEPT, heading: 'Kontrollbalansräkning', text: 'Upprättad i mars.' }
  const other = { concept: 'ViktigaExternaFaktorerPaverkatForetagetStallningResultat', heading: 'Externa faktorer', text: 'Räntor.' }

  it('prints the sentence when a kontrollbalansräkning was required and no item speaks for it', () => {
    expect(printsFixedKontrollbalansSentence(true, [])).toBe(true)
    expect(printsFixedKontrollbalansSentence(true, undefined)).toBe(true)
    expect(printsFixedKontrollbalansSentence(true, [other])).toBe(true)
  })

  it('leaves it out next to the matrix item with the company’s own text, and when none was required', () => {
    expect(printsFixedKontrollbalansSentence(true, [other, ownText])).toBe(false)
    expect(printsFixedKontrollbalansSentence(false, [])).toBe(false)
  })

  it('knows the matrix item by the concept the disclosure matrix gives it', () => {
    expect(DISCLOSURE_REQUIREMENTS.find((entry) => entry.id === 'fb.kontrollbalans')?.concept).toBe(KONTROLLBALANS_CONCEPT)
  })
})
