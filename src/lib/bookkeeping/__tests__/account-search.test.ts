import { describe, it, expect } from 'vitest'
import {
  foldText,
  buildAccountIndex,
  buildActiveAccountIndex,
  searchAccounts,
  type ChartAccountLike,
  type SearchableAccount,
} from '../account-search'
import { SE_ACCOUNT_SEARCH_WORDS } from '../bas-data/account-search-words'
import { BAS_REFERENCE } from '../bas-reference'

// Synthetic fixtures: `active` is a minimal chart, `catalog` is the full BAS
// superset (and includes the active rows, as the real catalog does).
const active: SearchableAccount[] = [
  { account_number: '1930', account_name: 'Företagskonto', account_class: 1, description: 'Företagets huvudsakliga bankkonto.' },
  { account_number: '5420', account_name: 'Programvaror', account_class: 5, description: 'Kostnader för mjukvara, prenumerationer och licenser.' },
  { account_number: '7010', account_name: 'Lönekostnader tjänstemän', account_class: 7, description: 'Bruttolöner till anställda tjänstemän.' },
]

const catalog: SearchableAccount[] = [
  ...active,
  { account_number: '6540', account_name: 'IT-tjänster', account_class: 6, description: 'Kostnader för extern IT-support, konsultation och drifttjänster.' },
  { account_number: '6550', account_name: 'Konsultarvoden', account_class: 6, description: 'Arvode till externa konsulter för rådgivning.' },
  { account_number: '6230', account_name: 'Datakommunikation', account_class: 6, description: 'Internet, bredband och fast uppkoppling.' },
  { account_number: '6570', account_name: 'Bankkostnader', account_class: 6, description: 'Avgifter för banktjänster och konsultation.' },
]

const idx = buildAccountIndex({ active, catalog })
const numbers = (items: { account_number: string }[]) => items.map((i) => i.account_number)

describe('foldText', () => {
  it('lowercases and strips Swedish diacritics', () => {
    expect(foldText('Lön')).toBe('lon')
    expect(foldText('Intäkter')).toBe('intakter')
    expect(foldText('IT-tjänster')).toBe('it-tjanster')
    expect(foldText('Ränta')).toBe('ranta')
  })
})

describe('searchAccounts', () => {
  it('returns the active chart (only) for an empty query', () => {
    const r = searchAccounts(idx, '')
    expect(numbers(r)).toEqual(['1930', '5420', '7010'])
    expect(r.every((i) => i.isActive)).toBe(true)
  })

  it('finds a catalog-only account by name even when it is not in the chart (the "IT" case)', () => {
    const r = searchAccounts(idx, 'IT')
    expect(numbers(r)).toContain('6540')
    expect(r.find((i) => i.account_number === '6540')?.isActive).toBe(false)
  })

  it('matches words that are not the leading word of the name', () => {
    expect(numbers(searchAccounts(idx, 'kommunikation'))).toContain('6230')
  })

  it('matches words found only in the description', () => {
    // "drifttjänster" appears only in 6540's description, not its name.
    expect(numbers(searchAccounts(idx, 'drifttjänster'))).toEqual(['6540'])
  })

  it('is diacritic-insensitive (query typed without å/ä/ö)', () => {
    expect(numbers(searchAccounts(idx, 'lonekostnader'))).toContain('7010')
    expect(numbers(searchAccounts(idx, 'lon'))).toContain('7010')
  })

  it('requires every token to match (token-AND), regardless of order or hyphen', () => {
    // Both tokens live in 6540 (one in the name, one in the description).
    expect(numbers(searchAccounts(idx, 'drift it'))).toEqual(['6540'])
    // "extern konsultation": 6540 has both in its description; 6550/6570 miss one.
    expect(numbers(searchAccounts(idx, 'extern konsultation'))).toEqual(['6540'])
  })

  it('prefix-matches account numbers across the full catalog', () => {
    const r = searchAccounts(idx, '65')
    expect(numbers(r).sort()).toEqual(['6540', '6550', '6570'])
    expect(r.every((i) => !i.isActive)).toBe(true)
  })

  it('dedupes an account present in both active and catalog, preferring the active row', () => {
    const r = searchAccounts(idx, '1930')
    expect(r).toHaveLength(1)
    expect(r[0].isActive).toBe(true)
  })

  it('ranks active accounts before catalog-only ones', () => {
    const r = searchAccounts(idx, 'kostnad')
    const firstCatalog = r.findIndex((i) => !i.isActive)
    const lastActive = r.map((i) => i.isActive).lastIndexOf(true)
    expect(lastActive).toBeLessThan(firstCatalog)
    // Within active, a name hit outranks a description-only hit.
    expect(r[0].account_number).toBe('7010')
  })

  it('ranks a name "starts-with" hit first', () => {
    // "konsult": 6550 "Konsultarvoden" (name starts) over 6570 (description only).
    const r = searchAccounts(idx, 'konsult')
    expect(r[0].account_number).toBe('6550')
  })

  it('returns nothing for a query that matches no account', () => {
    expect(searchAccounts(idx, 'zzzxyq')).toEqual([])
  })

  it('honours the result limit', () => {
    expect(searchAccounts(idx, '', 2)).toHaveLength(2)
    expect(searchAccounts(idx, '6', 2)).toHaveLength(2)
  })
})

// What was bought, in everyday words. The real catalogue here: which words are
// in no BAS text is the point.
describe('searchAccounts by what was bought', () => {
  const catalogue: SearchableAccount[] = BAS_REFERENCE.map((a) => ({
    ...a,
    search_words: SE_ACCOUNT_SEARCH_WORDS.get(a.account_number),
  }))
  // A chart row as the company has it: no words, and no description.
  const chartOf = (...rows: [string, string][]): SearchableAccount[] =>
    rows.map(([account_number, account_name]) => ({ account_number, account_name, account_class: Number(account_number[0]), description: null }))
  const bas = buildAccountIndex({ active: [], catalog: catalogue })
  const found = (query: string, index = bas) =>
    searchAccounts(index, query).map((i) => [i.account_number, i.matchedWord] as const)

  it('finds the accounts for friskvård, a julklapp and a påminnelse, which no BAS name or description says', () => {
    expect(found('friskvård')).toEqual([['7699', 'friskvård till anställda'], ['7690', 'friskvård till anställda']])
    for (const query of ['påminnelse', 'påminnelseavgift']) expect(found(query)).toEqual([['6991', 'påminnelseavgift från leverantör']])
    expect(numbers(searchAccounts(bas, 'julklapp')).sort()).toEqual(['5960', '6072', '7690', '7699'])
  })

  it('says who a gift is for, since the account depends on it', () => {
    const words = new Map(found('julklapp'))
    expect(words.get('7690')).toBe('julklapp till anställda')
    expect(words.get('6072')).toBe('julklapp till kund')
    expect(found('julklapp till personalen').map(([n]) => n)).toEqual(['7690', '7699'])
  })

  it('never suggests the deductible 6071 for a julklapp to a customer, not even when the chart has it', () => {
    const index = buildAccountIndex({ active: chartOf(['6071', 'Representation, avdragsgill']), catalog: catalogue })
    for (const query of ['julklapp', 'julklapp till kund', 'julklappar', 'julgåva']) {
      expect(found(query, index).map(([n]) => n)).not.toContain('6071')
    }
    expect(found('julklapp till kund', index).map(([n]) => n)).toEqual(['6072', '5960'])
    // A gift at a customer's jubilee can be deductible.
    expect(found('present till kund', index).map(([n]) => n)).toEqual(['6071', '6072', '5960'])
  })

  it('says whose course it is: 7610 is for staff, the owner of an enskild firma books on 6991', () => {
    const words = new Map(found('kurs'))
    expect(words.get('7610')).toBe('kurs för anställda')
    expect(words.get('6991')).toBe('kurs för ägaren i enskild firma')
  })

  it('lists a meal on the accounts that are not deductible, and a medlemsavgift on 6982 alone', () => {
    const suggested = (query: string) => found(query).filter(([, word]) => word).map(([n]) => n)
    expect(suggested('kundlunch')).toEqual(['6072'])
    expect(suggested('lunch')).toEqual(['6072', '7632'])
    expect(suggested('medlemsavgift')).toEqual(['6982'])
  })

  it("lists the company's own account that says the word first, then the suggestions, then the accidental hits", () => {
    const index = buildAccountIndex({ active: chartOf(['1930', 'Företagskonto'], ['5811', 'Tågresor'], ['5810', 'Biljetter']), catalog: catalogue })
    // "tåg" is inside "företag".
    expect(found('tåg', index).slice(0, 3)).toEqual([['5811', undefined], ['5810', 'tåg'], ['1930', undefined]])
    expect(found('tåg')[0]).toEqual(['5810', 'tåg'])
  })

  it('leaves the order alone when the query is no such word', () => {
    const chart = chartOf(['5460', 'Förbrukningsmaterial'])
    const index = buildAccountIndex({ active: chart, catalog: catalogue })
    expect(found('material', index)[0]).toEqual(['5460', undefined])
    // On the way to a word its accounts come last.
    const partly = searchAccounts(bas, 'bank')
    const byText = partly.filter((i) => !i.matchedWord)
    expect(byText.length).toBeGreaterThan(0)
    expect(partly.slice(0, byText.length)).toEqual(byText)
  })

  it('matches from the start of a word', () => {
    expect(numbers(searchAccounts(bas, 'gym'))).toEqual(['7699', '7690'])
    // "ymkort" is inside gymkort, not the start of a word.
    expect(searchAccounts(bas, 'ymkort')).toEqual([])
  })

  it('lists an account in the chart before one to be added', () => {
    const index = buildAccountIndex({ active: chartOf(['7690', 'Övriga personalkostnader']), catalog: catalogue })
    expect(found('friskvård', index).map(([n]) => n)).toEqual(['7690', '7699'])
  })

  it('finds nothing by a word when there is no catalogue', () => {
    expect(searchAccounts(buildAccountIndex({ active }), 'friskvård')).toEqual([])
  })

  it('knows every account a word is booked on', () => {
    const known = new Set(BAS_REFERENCE.map((a) => a.account_number))
    expect([...SE_ACCOUNT_SEARCH_WORDS.keys()].filter((n) => !known.has(n))).toEqual([])
  })
})

// The booking-dialog picker path (issue #1877): chart rows straight from
// /api/bookkeeping/accounts, indexed active-only, searched by number prefix
// or name. Synthetic fixture mirrors the reported case: 5460 active, plus a
// deactivated sibling that must never surface.
describe('buildActiveAccountIndex', () => {
  const chart: ChartAccountLike[] = [
    { account_number: '1930', account_name: 'Företagskonto', account_class: 1, is_active: true },
    { account_number: '5460', account_name: 'Förbrukningsmaterial', account_class: 5, is_active: true },
    { account_number: '5410', account_name: 'Förbrukningsinventarier', account_class: 5, is_active: false },
    // No is_active flag at all: counts as active (server already filtered).
    { account_number: '6212', account_name: 'Mobiltelefon', account_class: 6 },
  ]
  const activeIdx = buildActiveAccountIndex(chart)

  it('finds an active account by number prefix (the reported "5460" case)', () => {
    expect(numbers(searchAccounts(activeIdx, '5460'))).toEqual(['5460'])
    expect(numbers(searchAccounts(activeIdx, '54'))).toEqual(['5460'])
  })

  it('finds an active account by name, case-insensitively with åäö', () => {
    expect(numbers(searchAccounts(activeIdx, 'Förbrukningsmaterial'))).toEqual(['5460'])
    expect(numbers(searchAccounts(activeIdx, 'FÖRBRUKNINGSMATERIAL'))).toEqual(['5460'])
    expect(numbers(searchAccounts(activeIdx, 'forbrukningsmaterial'))).toEqual(['5460'])
  })

  it('excludes accounts explicitly marked inactive', () => {
    expect(numbers(searchAccounts(activeIdx, '5410'))).toEqual([])
    expect(numbers(searchAccounts(activeIdx, 'Förbrukningsinventarier'))).toEqual([])
  })

  it('treats rows without an is_active flag as active', () => {
    expect(numbers(searchAccounts(activeIdx, 'mobiltelefon'))).toEqual(['6212'])
  })

  it('marks every indexed row as active for the result renderer', () => {
    expect(searchAccounts(activeIdx, '').every((i) => i.isActive)).toBe(true)
  })
})
