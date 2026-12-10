/**
 * The K3 document in print. Bolagsverket turns the filed XHTML into the PDF
 * it keeps, and a page prints on one sheet with its header only while it
 * fits one (print-model.ts). A complete K3 report (makeCompleteK3Input) is
 * longer than a sheet on every page that can be: each page must fit a sheet
 * by the page model's own measure, every header must count the sheets, and
 * a text divided between pages must hold, along its continuations, the text
 * it held undivided (Inline XBRL 1.1, 4.1 and 11.1).
 */
import { describe, expect, it } from 'vitest'
import { XMLValidator } from 'fast-xml-parser'
import { generateK3IxbrlDocument } from '../document/k3-document'
import { pageHeight, printBlock, SHEET_HEIGHT } from '../document/print-model'
import { paragraphs } from '../document/xml'
import { makeCompleteK3Input } from './fixtures'

/** Each page's markup under its header. */
function pageBodies(xhtml: string): string[] {
  return xhtml
    .split(/<div class="ar-page" id="ar-page-\d+"><div class="ar-page-hdr">/)
    .slice(1)
    .map((page) =>
      page.slice(page.indexOf('</div>\n') + '</div>\n'.length).replace(/<\/div>(?:\n|<\/div><\/body>\n<\/html>\n?)$/, ''),
    )
}

/** What a fact and its continuations hold, read along the chain. */
function chainOf(xhtml: string, name: string): string {
  const fact = new RegExp(
    `<ix:nonNumeric contextRef="[^"]+" name="se-gen-base:${name}"(?: continuedAt="([^"]+)")?>([\\s\\S]*?)</ix:nonNumeric>`,
  ).exec(xhtml)
  if (!fact) throw new Error(`No fact ${name}`)
  let next = fact[1]
  let content = fact[2]
  while (next) {
    const part = new RegExp(`<ix:continuation id="${next}"(?: continuedAt="([^"]+)")?>([\\s\\S]*?)</ix:continuation>`).exec(xhtml)
    if (!part) throw new Error(`No continuation ${next}`)
    next = part[1]
    content += part[2]
  }
  return content
}

describe.each(['separate_statement', 'management_report'] as const)(
  'a complete K3 report, the equity specification placed as %s',
  (placement) => {
    const input = makeCompleteK3Input()
    input.k3!.equity = { ...input.k3!.equity, placement }
    const { xhtml } = generateK3IxbrlDocument(input)
    const pages = pageBodies(xhtml)

    it('is well-formed', () => {
      expect(XMLValidator.validate(xhtml)).toBe(true)
    })

    it('divides every page so that it fits a sheet, and never ends a page with a heading', () => {
      expect(pages.length).toBeGreaterThan(20)
      for (const page of pages) {
        expect(pageHeight([printBlock(page)])).toBeLessThanOrEqual(SHEET_HEIGHT)
        expect(page).not.toMatch(/<\/h[1-4]>\s*$/)
      }
    })

    it('numbers every header by its sheet, out of the same total', () => {
      const headers = [...xhtml.matchAll(/<span class="ar-page-no">(\d+) \((\d+)\)<\/span>/g)]
      expect(headers.map((match) => Number(match[1]))).toEqual(pages.map((_, index) => index + 1))
      expect(new Set(headers.map((match) => Number(match[2])))).toEqual(new Set([pages.length]))
    })

    it('divides each statement between its rows and repeats its heading and head row on every page of it', () => {
      const statements = [
        ['Resultaträkning', 'Resultaträkning (kr)'],
        ['Balansräkning', 'Balansräkning: Tillgångar (kr)'],
        ['Balansräkning', 'Balansräkning: Eget kapital och skulder (kr)'],
        ['Kassaflödesanalys', 'Kassaflödesanalys (kr)'],
      ]
      for (const [heading, title] of statements) {
        const statement = pages.filter((page) => page.includes(`<th>${title}</th>`))
        expect(statement.length).toBeGreaterThan(1)
        for (const page of statement) expect(page.startsWith(`<h2>${heading}</h2><table><tr><th>${title}</th>`)).toBe(true)
      }
    })

    it('continues each long tagged text on the pages after its first, holding the text it held undivided', () => {
      const fb = input.forvaltningsberattelse
      const k3 = input.k3!
      const noteTexts = input.noter.flatMap((note) => [
        ...(note.conceptTexts ?? []).flatMap((part) => (part.concept ? [[part.concept, part.text]] : [])),
        ...(note.concept ? [[note.concept, note.body]] : []),
        ...(note.title === 'Lån till ledande befattningshavare'
          ? [['NotLanSakerheterAtagandenFormanLedandeBefattningshavare', note.body]]
          : []),
      ])
      const texts = [
        ['VerksamhetenArtInriktning', fb.allmantOmVerksamheten],
        ['ViktigaForhallandenVasentligaHandelser', fb.vasentligaHandelser],
        ...k3.forvaltningsberattelse.flatMap((item) => (item.concept ? [[item.concept, item.text]] : [])),
        ['DispositionerVinstForlustKommentar', fb.resultatdisposition.kommentar ?? ''],
        ['ForandringEgetKapitalKommentar', k3.equity.comment ?? ''],
        ...noteTexts,
      ]
      expect(texts.length).toBeGreaterThan(15)
      for (const [name, text] of texts) expect(chainOf(xhtml, name)).toBe(paragraphs(text))
      // A text taller than a sheet goes on whatever comes before it.
      for (const name of ['VerksamhetenArtInriktning', 'RedovisningsVarderingsprinciper']) {
        expect(xhtml).toContain(`continuedAt="${name}_forts"`)
      }
    })

    it('gives every continuation an id of its own, continued at from exactly one place', () => {
      const ids = [...xhtml.matchAll(/ id="([^"]+)"/g)].map((match) => match[1])
      expect(new Set(ids).size).toBe(ids.length)
      const continuations = [...xhtml.matchAll(/<ix:continuation id="([^"]+)"/g)].map((match) => match[1])
      const continuedAt = [...xhtml.matchAll(/ continuedAt="([^"]+)"/g)].map((match) => match[1])
      expect(continuations.length).toBeGreaterThan(5)
      expect([...continuedAt].sort()).toEqual([...continuations].sort())
    })

    it('divides the signatures between signers, the heading with the first and the påteckning after the last', () => {
      const signing = pages.filter((page) => page.includes('class="ar-sign-name"'))
      expect(signing.length).toBeGreaterThan(1)
      expect(signing[0]).toMatch(/^<h2>Underskrifter<\/h2>/)
      const names = [...xhtml.matchAll(/<span class="sig">([^<]+)<\/span>/g)].map((match) => match[1])
      const signers = input.underskrifter.signers.map((signer) => `${signer.firstName} ${signer.lastName}`)
      expect(names.slice(0, signers.length)).toEqual(signers)
      expect(signing[signing.length - 1]).toContain('Revisorspåteckning')
    })
  },
)
