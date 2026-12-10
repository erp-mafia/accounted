/**
 * A K3 note made of parts, each tagged with its concept: one fact per run of
 * a concept, never a second fact of a concept with another text.
 */
import { describe, expect, it } from 'vitest'
import { DISCLOSURE_REQUIREMENTS } from '@/lib/bokslut/arsredovisning/disclosures'
import { buildK3RedovisningsPrinciper } from '@/lib/bokslut/arsredovisning/k3-noter-builder'
import { FactWriter } from '../document/ix'
import { renderConceptTexts, textConceptContext } from '../document/note-concepts'
import { K3_AB_RISBS_2021_10_31 } from '../taxonomy/entry-points'
import { getRegistry } from '../taxonomy/registry'

const registry = getRegistry(K3_AB_RISBS_2021_10_31.registryId)

function render(parts: Array<{ concept: string | null; text: string }>): string {
  const writer = new FactWriter(K3_AB_RISBS_2021_10_31, registry, '556999-9997')
  writer.addDurationContext('period0', '2025-01-01', '2025-12-31')
  writer.addInstantContext('balans0', '2025-12-31')
  return renderConceptTexts(writer, registry, parts).join('\n')
}

describe('renderConceptTexts', () => {
  it('makes one fact of consecutive parts of a concept', () => {
    expect(
      render([
        { concept: 'RedovisningsVarderingsprinciper', text: 'Ramverket.' },
        { concept: 'RedovisningsVarderingsprinciper', text: 'Värderingen.' },
        { concept: 'RedovisningsprinciperLeasing', text: 'Leasing.' },
      ]),
    ).toBe(
      '<ix:nonNumeric contextRef="period0" name="se-gen-base:RedovisningsVarderingsprinciper"><p>Ramverket.</p>\n<p>Värderingen.</p></ix:nonNumeric>\n' +
        '<ix:nonNumeric contextRef="period0" name="se-gen-base:RedovisningsprinciperLeasing"><p>Leasing.</p></ix:nonNumeric>',
    )
  })

  it('prints untagged a part without a concept, with one the registry lacks, or of a concept already used', () => {
    const html = render([
      { concept: 'RedovisningsprinciperLeasing', text: 'Leasing.' },
      { concept: null, text: 'Utan begrepp.' },
      { concept: 'RedovisningsprinciperSomInteFinns', text: 'Okänt begrepp.' },
      { concept: 'RedovisningsprinciperLeasing', text: 'Leasing igen.' },
    ])
    expect(html.match(/<ix:nonNumeric/g)).toHaveLength(1)
    expect(html).toContain('<p>Utan begrepp.</p>')
    expect(html).toContain('<p>Okänt begrepp.</p>')
    expect(html).toContain('<p>Leasing igen.</p>')
  })
})

describe('the concepts the K3 notes carry', () => {
  const note1 = buildK3RedovisningsPrinciper({ hasComponents: true, deferredTax: 'none', hasCapitalizedLease: false })
  const note1Concepts = new Set((note1.conceptTexts ?? []).map((part) => part.concept))
  // The requirement's concept and the ones its choices name (not.avvikelser).
  const matrixConcepts = DISCLOSURE_REQUIREMENTS.filter((entry) => entry.placement !== 'management_report').flatMap(
    (entry) => [entry.concept, ...(entry.choices ?? []).map((choice) => choice.concept)].filter((concept): concept is string => Boolean(concept)),
  )

  it('are text concepts of the K3 registry, each in the year’s context', () => {
    const concepts = [...note1Concepts, ...matrixConcepts].filter((concept): concept is string => Boolean(concept))
    expect(concepts.length).toBeGreaterThan(15)
    for (const concept of concepts) expect(textConceptContext(registry, concept), concept).toBe('period0')
  })

  it('give each principle and note of the matrix a concept of its own, none of note 1’s own', () => {
    expect(new Set(matrixConcepts).size).toBe(matrixConcepts.length)
    for (const concept of matrixConcepts) expect(note1Concepts.has(concept), concept).toBe(false)
  })
})
