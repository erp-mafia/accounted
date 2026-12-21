/**
 * ArsredovisningEjTaggadInformation is read off the rendered pages: true
 * once any information sits outside a fact, false when only labels, signs
 * and the wording around facts are untagged.
 */
import { describe, expect, it } from 'vitest'
import { carriesUntaggedInformation } from '../document/tagging-status'

const fact = (inner: string) => `<ix:nonNumeric contextRef="period0" name="se-gen-base:X">${inner}</ix:nonNumeric>`
const amount = (value: string) =>
  `<ix:nonFraction contextRef="balans0" name="se-gen-base:Y" unitRef="SEK" decimals="0" scale="0" format="ixt:numspacecomma">${value}</ix:nonFraction>`

describe('carriesUntaggedInformation', () => {
  it('is false when every text is a fact, a heading or a table header', () => {
    expect(
      carriesUntaggedInformation([
        `<h2>Förvaltningsberättelse</h2>\n<h3>Verksamheten</h3>\n${fact('<p>Bolaget bedriver konsultverksamhet.</p>')}`,
        `<table><tr><th>Nettoomsättning</th><th class="num">2025-12-31</th></tr><tr><th>Kassa och bank</th><td class="num">${amount('120 000')}</td></tr></table>`,
      ]),
    ).toBe(false)
  })

  it('reads the wording around a fact and a presentational sign as part of the fact', () => {
    expect(
      carriesUntaggedInformation([
        `<p class="note-fact">Belopp som förfaller senare än fem år efter balansdagen: ${amount('0')} kr.</p>`,
        `<table><tr><th>Årets resultat</th><td class="num">−${amount('40 000')}</td></tr></table>`,
      ]),
    ).toBe(false)
  })

  it('is true for a row header marked untagged: what the row is about is given in words only', () => {
    const rowOf = (header: string) => `<table><tr>${header}<td class="num">${amount('85 000')}</td></tr></table>`
    expect(carriesUntaggedInformation([rowOf('<th scope="row" class="indent">Företagsinteckningar</th>')])).toBe(false)
    expect(carriesUntaggedInformation([rowOf('<th scope="row" class="indent untagged">Tillgångar med äganderättsförbehåll</th>')])).toBe(true)
  })

  it('is true for a paragraph without a fact', () => {
    expect(carriesUntaggedInformation([`${fact('<p>Tagged.</p>')}<p>Inga skulder förfaller senare än fem år efter balansdagen.</p>`])).toBe(true)
  })

  it('is true for an untagged figure, even next to a fact', () => {
    expect(carriesUntaggedInformation([`<p>Aktiekapitalet uppgår till ${amount('25 000')} kr fördelat på 250 aktier.</p>`])).toBe(true)
  })

  it('is true for an untagged amount in a table cell', () => {
    expect(carriesUntaggedInformation([`<table><tr><th>Summa</th><td class="num">12 000</td></tr></table>`])).toBe(true)
  })

  it('reads a character reference as a space, not as a word', () => {
    expect(carriesUntaggedInformation([`<table><tr><th>Summa</th><td class="num">&#160;&amp;</td></tr></table>`])).toBe(false)
  })

  it('reads the pages the notes are divided into', () => {
    expect(carriesUntaggedInformation([{ html: '<h3>Not 3 Långfristiga skulder</h3><p>Inga.</p>' }])).toBe(true)
    expect(carriesUntaggedInformation([{ html: `<h3>Not 4 Ställda säkerheter</h3>${fact('<p>Inga.</p>')}` }])).toBe(false)
  })
})
