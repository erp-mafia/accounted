/**
 * The K3 notes of figures in the iXBRL document (document/note-figures.ts):
 * each amount tagged with its concept in the year's context, a deducted
 * amount with its minus outside the fact, an amount that repeats a balance
 * sheet post only with the post's own value, and the comment one text fact.
 */
import { describe, expect, it } from 'vitest'
import { generateK3IxbrlDocument } from '../document/k3-document'
import { makeK3RegisterNotesInput } from './fixtures'

/** The monetary facts of a concept: context, displayed value and whether a minus stands before the fact. */
function moneyFacts(xhtml: string, concept: string): Array<{ context: string; shown: string; minusBefore: boolean; sign: boolean }> {
  return [...xhtml.matchAll(/(−?)<ix:nonFraction ([^>]*)>([^<]*)<\/ix:nonFraction>/g)]
    .filter((match) => match[2].includes(`name="se-gen-base:${concept}"`))
    .map((match) => ({
      context: /contextRef="([^"]+)"/.exec(match[2])![1],
      shown: match[3],
      minusBefore: match[1] === '−',
      sign: match[2].includes('sign="-"'),
    }))
}

/** The text facts of a concept, by context, each with its markup as the document holds it. */
function textFacts(xhtml: string, concept: string): Array<{ context: string; html: string }> {
  return [...xhtml.matchAll(/<ix:nonNumeric ([^>]*)>([\s\S]*?)<\/ix:nonNumeric>/g)]
    .filter((match) => match[1].includes(`name="se-gen-base:${concept}"`))
    .map((match) => ({ context: /contextRef="([^"]+)"/.exec(match[1])![1], html: match[2] }))
}

describe('the K3 notes of figures in the iXBRL document', () => {
  it('prints the register notes where the K3 element list puts their concepts', () => {
    const { xhtml } = generateK3IxbrlDocument(makeK3RegisterNotesInput())
    const headings = [...xhtml.matchAll(/<h3 id="not-\d+">Not \d+ ([^<]*)<\/h3>/g)].map((match) => match[1])
    expect(headings).toEqual([
      'Redovisnings- och värderingsprinciper',
      'Operationella leasingavtal',
      'Medelantal anställda',
      'Finansiella leasingavtal',
      'Upparbetad men ej fakturerad intäkt',
      'Långfristiga skulder',
      'Fakturerad men ej upparbetad intäkt',
      'Ställda säkerheter',
      'Eventualförpliktelser',
      'Koncernförhållanden',
    ])
  })

  it('tags the gross amounts of pågående arbeten on the balansdag, the deducted one with its minus outside the fact', () => {
    const { xhtml, warnings } = generateK3IxbrlDocument(makeK3RegisterNotesInput())
    expect(moneyFacts(xhtml, 'UpparbetadEjFaktureradIntaktUpparbetat')).toEqual([
      { context: 'balans0', shown: '580 000', minusBefore: false, sign: false },
    ])
    expect(moneyFacts(xhtml, 'UpparbetadEjFaktureradIntaktFakturerat')).toEqual([
      { context: 'balans0', shown: '350 000', minusBefore: true, sign: false },
    ])
    expect(moneyFacts(xhtml, 'FaktureradEjUpparbetadIntaktFakturerat')).toEqual([
      { context: 'balans0', shown: '160 000', minusBefore: false, sign: false },
    ])
    expect(moneyFacts(xhtml, 'FaktureradEjUpparbetadIntaktUpparbetat')).toEqual([
      { context: 'balans0', shown: '100 000', minusBefore: true, sign: false },
    ])
    // The redovisat värde repeats the balance sheet post: tagged in both places, with one value.
    for (const [post, shown] of [
      ['UpparbetadEjFaktureradIntakt', '230 000'],
      ['FaktureradEjUpparbetadIntakt', '60 000'],
    ]) {
      const facts = moneyFacts(xhtml, post).filter((fact) => fact.context === 'balans0')
      expect(facts).toHaveLength(2)
      expect(new Set(facts.map((fact) => fact.shown))).toEqual(new Set([shown]))
    }
    const [comment] = textFacts(xhtml, 'NotUpparbetadEjFaktureradIntaktKommentar')
    expect(comment.context).toBe('period0')
    expect(comment.html).toMatch(/^<p>Enligt K3 punkt 23\.27 har den upparbetade intäkten på varje uppdrag minskats/)
    expect(textFacts(xhtml, 'NotFaktureradEjUpparbetadIntaktKommentar')).toHaveLength(1)
    expect(warnings.filter((warning) => warning.includes('skiljer sig från balansräkningens post'))).toEqual([])
  })

  it('tags the operationella leasingavtal in the year\'s context, as the taxonomy defines them, and the description', () => {
    const { xhtml } = generateK3IxbrlDocument(makeK3RegisterNotesInput())
    const fact = (concept: string) => moneyFacts(xhtml, `OperationellaLeasingavtalLeasetagare${concept}`)
    expect(fact('KostnadsfordaLeasingavgifter')).toEqual([{ context: 'period0', shown: '95 000', minusBefore: false, sign: false }])
    expect(fact('FramtidaMinimileaseavgifterInomEttAr')).toEqual([{ context: 'period0', shown: '100 000', minusBefore: false, sign: false }])
    expect(fact('FramtidaMinimileaseavgifterMellanEttOchFemAr')).toEqual([
      { context: 'period0', shown: '250 000', minusBefore: false, sign: false },
    ])
    expect(fact('FramtidaMinimileaseavgifterSenareFemAr')).toEqual([{ context: 'period0', shown: '0', minusBefore: false, sign: false }])
    expect(fact('FramtidaMinimileaseavgifter')).toEqual([{ context: 'period0', shown: '350 000', minusBefore: false, sign: false }])
    expect(textFacts(xhtml, 'NotOperationellaLeasingavtalLeasetagareKommentar')).toEqual([
      { context: 'period0', html: '<p>Bolaget hyr sina lokaler och två bilar.</p>' },
    ])
  })

  it('tags the carrying amount of the finansiella leasingavtal per post on the balansdag', () => {
    const { xhtml } = generateK3IxbrlDocument(makeK3RegisterNotesInput())
    expect(moneyFacts(xhtml, 'FinansiellaLeasingavtalLeasetagareMaskinerAndraTekniskaAnlaggningar')).toEqual([
      { context: 'balans0', shown: '66 316', minusBefore: false, sign: false },
    ])
  })

  it('leaves a redovisat värde the balance sheet does not print untagged, and says so', () => {
    const input = makeK3RegisterNotesInput()
    input.br = { ...input.br, UpparbetadEjFaktureradIntakt: { ...input.br.UpparbetadEjFaktureradIntakt, current: 229_000 } }
    const { xhtml, warnings } = generateK3IxbrlDocument(input)
    // The balance sheet's own fact only.
    expect(moneyFacts(xhtml, 'UpparbetadEjFaktureradIntakt').filter((fact) => fact.context === 'balans0')).toEqual([
      { context: 'balans0', shown: '229 000', minusBefore: false, sign: false },
    ])
    expect(warnings).toContain(
      'Upparbetad men ej fakturerad intäkt: redovisat värde i noten (230000 kr) skiljer sig från balansräkningens post (229000 kr): beloppet i noten är inte taggat. Stäm av registret mot bokföringen innan inlämning.',
    )
  })
})
