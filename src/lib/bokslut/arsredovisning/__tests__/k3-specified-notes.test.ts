/**
 * The K3 notes whose rows are the company's own above a fixed sum
 * (k3-specified-notes.ts), from the register's amounts and the ledger to the
 * tuples of the iXBRL document: the rows add up to the sum, the sum of the
 * periodiseringsfonder is the balance sheet post, and what cannot be said
 * whole is not said.
 */
import { describe, expect, it } from 'vitest'
import type { SecurityKindSum } from '@/lib/commitments/note-text'
import { generateK3IxbrlDocument } from '@/lib/bokslut/ixbrl/document/k3-document'
import { k2BrPostForAccount } from '@/lib/bokslut/ixbrl/k2-mapper'
import { makeK3Input } from '@/lib/bokslut/ixbrl/__tests__/fixtures'
import type { TrialBalanceRow } from '@/types'
import { contingentLiabilityFigures, pledgedSecurityFigures, specifiedNoteBody, taxAllocationReservesNote } from '../k3-specified-notes'
import type { NoteFigures } from '../note-figures'
import type { NoteEntry } from '../types'

const plain = (text: string) => text.replace(/\u00a0/g, ' ')
const pledged = (kind: SecurityKindSum['kind'], label: string, amount: number, forGroup = false, ownAgreement = !forGroup): SecurityKindSum => ({
  kind,
  label,
  for_group_company: forGroup,
  for_own_agreement: ownAgreement,
  amount,
})

const SECURITIES = [
  pledged('foretagsinteckning', 'Företagsinteckningar', 500_000),
  pledged('aganderattsforbehall', 'Tillgångar med äganderättsförbehåll', 85_000),
  pledged('fastighetsinteckning', 'Fastighetsinteckningar', 200_000, true),
]
const CONTINGENCIES = [
  pledged('borgen', 'Borgensförbindelser', 50_000),
  pledged('other_contingency', 'Övriga eventualförpliktelser', 20_000),
  pledged('borgen', 'Borgensförbindelser', 300_000, true),
]

const fund = (account: string, amount: number, name = 'Periodiseringsfond'): TrialBalanceRow =>
  ({ account_number: account, account_name: name, closing_debit: 0, closing_credit: amount, opening_debit: 0, opening_credit: 0 }) as TrialBalanceRow

const reserves = (rows: TrialBalanceRow[], printed: number | undefined, periodEnd = '2025-12-31') =>
  taxAllocationReservesNote({ rows, periodEnd, printed, postOfAccount: (account) => k2BrPostForAccount(account, 'aktiebolag') })

function documentOf(notes: Array<{ title: string; figures: NoteFigures | null }>) {
  const input = makeK3Input()
  const added: NoteEntry[] = notes.map((note) => ({ number: 0, title: note.title, ...specifiedNoteBody(note.figures, null) }))
  input.noter = [...input.noter.filter((note) => !notes.some((n) => n.title === note.title)), ...added].map((note, index) => ({
    ...note,
    number: index + 1,
  }))
  return generateK3IxbrlDocument(input)
}

/** Every fact of a tuple: its name, order, context and text, by the tuple's declaration. */
function tuplesOf(xhtml: string, name: string) {
  return [...xhtml.matchAll(new RegExp(`<ix:tuple name="se-gaap-ext:${name}" tupleID="([^"]+)"`, 'g'))].map(([, id]) =>
    [...xhtml.matchAll(/<ix:(?:nonNumeric|nonFraction) ([^>]*)>([^<]*)<\/ix:/g)]
      .filter(([, attrs]) => attrs.includes(`tupleRef="${id}"`))
      .map(([, attrs, text]) => ({
        name: /name="[^:"]+:([^"]+)"/.exec(attrs)![1],
        order: /order="([^"]+)"/.exec(attrs)![1],
        context: /contextRef="([^"]+)"/.exec(attrs)![1],
        text: plain(text),
      }))
      .sort((a, b) => a.order.localeCompare(b.order)),
  )
}
const factsOf = (xhtml: string, concept: string) =>
  [...xhtml.matchAll(new RegExp(`<ix:\\w+ [^>]*name="se-gen-base:${concept}"[^>]*>([^<]*)<`, 'g'))].map((match) => plain(match[1]))

describe('Ställda säkerheter from the register', () => {
  it('gives the types for own debts and for group companies, and one sum', () => {
    expect(plain(specifiedNoteBody(pledgedSecurityFigures(SECURITIES), null).body)).toBe(
      [
        'För egna skulder och avsättningar',
        '  Företagsinteckningar: 500 000 kr',
        '  Tillgångar med äganderättsförbehåll: 85 000 kr',
        'Till förmån för koncernföretag',
        '  Fastighetsinteckningar: 200 000 kr',
        'Summa ställda säkerheter: 785 000 kr',
      ].join('\n'),
    )
  })

  it('does not say whose debt a security is for when the register does not', () => {
    const unsaid = pledged('fastighetsinteckning', 'Fastighetsinteckningar', 1_200_000, false, false)
    const figures = pledgedSecurityFigures([unsaid, ...SECURITIES])
    expect(plain(specifiedNoteBody(figures, null).body).split('\n').slice(0, 2)).toEqual([
      'Fastighetsinteckningar: 1 200 000 kr',
      'För egna skulder och avsättningar',
    ])
    const { xhtml } = documentOf([{ title: 'Ställda säkerheter', figures: pledgedSecurityFigures([unsaid]) }])
    expect(xhtml).not.toContain('StalldaSakerheterEgnaSkulderAvsattningar')
    expect(factsOf(xhtml, 'StalldaSakerheter')).toEqual(['1 200 000'])
  })

  it('is a tuple per type with the sum a fact of its own; a type the vallista does not have stands in words', () => {
    const { xhtml } = documentOf([{ title: 'Ställda säkerheter', figures: pledgedSecurityFigures(SECURITIES) }])
    const own = 'StalldaSakerheterEgnaSkulderAvsattningar'
    expect(tuplesOf(xhtml, `${own}Tuple`)).toEqual([
      [
        { name: 'StalldaSakerheterList', order: '2.0', context: 'balans0', text: 'se-mem-base:StalldaSakerheterForetagsinteckningarMember' },
        { name: own, order: '3.0', context: 'balans0', text: '500 000' },
      ],
      [{ name: own, order: '3.0', context: 'balans0', text: '85 000' }],
    ])
    const group = 'StalldaSakerheterFormanKoncernIntresseGemensamtStyrdaForetag'
    expect(tuplesOf(xhtml, `${group}Tuple`)).toEqual([
      [
        { name: 'StalldaSakerheterList', order: '1.0', context: 'balans0', text: 'se-mem-base:StalldaSakerheterFastighetsinteckningarMember' },
        { name: group, order: '2.0', context: 'balans0', text: '200 000' },
      ],
    ])
    expect(factsOf(xhtml, 'StalldaSakerheter')).toEqual(['785 000'])
    expect(xhtml).toContain('<th scope="row" class="indent untagged">Tillgångar med äganderättsförbehåll</th>')
  })

  it('leaves the row untagged where the tuple demands a type the register cannot name', () => {
    const figures = pledgedSecurityFigures([pledged('other_security', 'Andra ställda säkerheter', 40_000, true)])
    const { xhtml } = documentOf([{ title: 'Ställda säkerheter', figures }])
    expect(tuplesOf(xhtml, 'StalldaSakerheterFormanKoncernIntresseGemensamtStyrdaForetagTuple')).toEqual([])
    expect(factsOf(xhtml, 'StalldaSakerheterFormanKoncernIntresseGemensamtStyrdaForetag')).toEqual([])
    expect(plain(xhtml)).toContain('Andra ställda säkerheter</th><td class="num">40 000</td>')
    expect(factsOf(xhtml, 'StalldaSakerheter')).toEqual(['40 000'])
  })

  it('rounds the rows so that they add up to the sum', () => {
    const figures = pledgedSecurityFigures([
      pledged('foretagsinteckning', 'Företagsinteckningar', 1000.4),
      pledged('fastighetsinteckning', 'Fastighetsinteckningar', 2000.4),
    ])!
    expect(figures.rows.flatMap((r) => (r.kind === 'amount' ? [r.amount] : []))).toEqual([1000, 2001, 3001])
  })

  it('is no specification when nothing is registered: the note says Inga.', () => {
    expect(specifiedNoteBody(pledgedSecurityFigures([]), null)).toEqual({ body: 'Inga.' })
    expect(specifiedNoteBody(contingentLiabilityFigures([]), 'Egen text.')).toEqual({ body: 'Egen text.' })
  })
})

describe('Eventualförpliktelser from the register', () => {
  it('is a tuple per type, the sum, and what was given for group companies as the comment', () => {
    const figures = contingentLiabilityFigures(CONTINGENCIES)
    expect(plain(specifiedNoteBody(figures, null).body)).toBe(
      'Borgensförbindelser: 350 000 kr\nÖvriga eventualförpliktelser: 20 000 kr\nSumma eventualförpliktelser: 370 000 kr\n\nVarav till förmån för koncernföretag 300 000 kr.',
    )
    const { xhtml } = documentOf([{ title: 'Eventualförpliktelser', figures }])
    expect(tuplesOf(xhtml, 'EventualForpliktelserTuple')).toEqual([
      [
        { name: 'EventualForpliktelserTyp', order: '1.0', context: 'balans0', text: 'Borgensförbindelser' },
        { name: 'EventualForpliktelserPerTyp', order: '2.0', context: 'balans0', text: '350 000' },
      ],
      [
        { name: 'EventualForpliktelserTyp', order: '1.0', context: 'balans0', text: 'Övriga eventualförpliktelser' },
        { name: 'EventualForpliktelserPerTyp', order: '2.0', context: 'balans0', text: '20 000' },
      ],
    ])
    expect(factsOf(xhtml, 'EventualForpliktelser')).toEqual(['370 000'])
    expect(xhtml).toContain('name="se-gen-base:NotEventualForpliktelserKommentar"')
  })
})

describe('Periodiseringsfonder from the ledger', () => {
  it('gives the funds per year, oldest first, both number series together, and the post as their sum', () => {
    const note = reserves([fund('2124', 30_000), fund('2122', 10_000), fund('2132', 5_000), fund('2440', 9_000)], 45_000)!
    expect(note.title).toBe('Periodiseringsfonder')
    expect(plain(note.body)).toBe(
      'Periodiseringsfond 2022: 15 000 kr\nPeriodiseringsfond 2024: 30 000 kr\nSumma periodiseringsfonder: 45 000 kr',
    )
  })

  it('is a tuple per fund, and the sum repeats the balance sheet post with its value', () => {
    // The fixture's balance sheet prints 40 000 on the post.
    const { figures } = reserves([fund('2122', 15_000), fund('2124', 25_000)], 40_000)!
    const { xhtml, warnings } = documentOf([{ title: 'Periodiseringsfonder', figures: figures! }])
    expect(tuplesOf(xhtml, 'PerioderingsfonderSpecifikationTuple')).toEqual(
      [['2022', '15 000'], ['2024', '25 000']].map(([year, amount]) => [
        { name: 'PerioderingsfonderSpecifikationFondAr', order: '1.0', context: 'balans0', text: year },
        { name: 'PerioderingsfonderSpecifikation', order: '2.0', context: 'balans0', text: amount },
      ]),
    )
    const current = [...xhtml.matchAll(/<ix:nonFraction [^>]*name="se-gen-base:Periodiseringsfonder"[^>]*>([^<]*)</g)].filter((match) =>
      match[0].includes('contextRef="balans0"'),
    )
    expect(current.map((match) => plain(match[1]))).toEqual(['40 000', '40 000'])
    expect(warnings.filter((warning) => warning.startsWith('Periodiseringsfonder:'))).toEqual([])
  })

  it.each([
    ['an account that names no year', [fund('2110', 40_000)], 40_000],
    ['an account named for another year', [fund('2124', 40_000, 'Periodiseringsfond 2023')], 40_000],
    ['a year no fund can be left from', [fund('2127', 40_000)], 40_000],
    ['a fund with a debit balance', [fund('2123', -10_000), fund('2124', 50_000)], 40_000],
    ['a sum that is not the printed post', [fund('2124', 40_000)], 50_000],
    ['no post in the balance sheet', [fund('2124', 40_000)], undefined],
    ['no funds', [], undefined],
  ])('gives no note for %s', (_case, rows, printed) => {
    expect(reserves(rows, printed)).toBeNull()
  })
})
