import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  bankRowMatchesSearch,
  readSearchPages,
  rowSearchQuery,
  SEARCH_ALL_PAGE_LIMIT,
  skattekontoRowMatchesSearch,
} from '../row-search'

describe('rowSearchQuery', () => {
  it('trims and lowercases what was typed', () => {
    expect(rowSearchQuery('  ICA Maxi ')).toBe('ica maxi')
    expect(rowSearchQuery('   ')).toBe('')
  })
})

describe('bankRowMatchesSearch', () => {
  const row = { description: 'ICA MAXI STOCKHOLM', date: '2026-03-15', amount: -1250.5 }

  it('finds a row by its text, its date as written and its amount as stored', () => {
    expect(bankRowMatchesSearch(row, rowSearchQuery('maxi'))).toBe(true)
    expect(bankRowMatchesSearch(row, rowSearchQuery('2026-03'))).toBe(true)
    expect(bankRowMatchesSearch(row, rowSearchQuery('1250'))).toBe(true)
    expect(bankRowMatchesSearch(row, rowSearchQuery('-1250.5'))).toBe(true)
  })

  it('misses a row that holds none of it', () => {
    expect(bankRowMatchesSearch(row, rowSearchQuery('spotify'))).toBe(false)
    expect(bankRowMatchesSearch(row, rowSearchQuery('2025-'))).toBe(false)
  })

  it('matches every row on an empty search, and a row without a text by its date or amount', () => {
    expect(bankRowMatchesSearch(row, '')).toBe(true)
    expect(bankRowMatchesSearch({ description: null, date: '2026-03-15', amount: 99 }, '99')).toBe(true)
    expect(bankRowMatchesSearch({ description: null, date: '2026-03-15', amount: 99 }, 'ica')).toBe(false)
  })

  it('finds nothing in a date or an amount a row lacks', () => {
    const unread = { description: 'scan.pdf', date: null, amount: null }
    expect(bankRowMatchesSearch(unread, 'scan')).toBe(true)
    expect(bankRowMatchesSearch(unread, 'null')).toBe(false)
    expect(bankRowMatchesSearch(unread, '2026')).toBe(false)
  })
})

describe('readSearchPages', () => {
  const pages = (answers: boolean[]) => {
    let calls = 0
    const readPage = async () => answers[Math.min(calls++, answers.length - 1)]
    return { readPage, calls: () => calls }
  }

  it('reads at most SEARCH_ALL_PAGE_LIMIT pages a press while more remain', async () => {
    const reader = pages([true])
    expect(await readSearchPages(reader.readPage, () => true)).toBe(SEARCH_ALL_PAGE_LIMIT)
    expect(reader.calls()).toBe(SEARCH_ALL_PAGE_LIMIT)
    expect(SEARCH_ALL_PAGE_LIMIT).toBe(10)
  })

  it('stops when no page is left, or a page fails', async () => {
    const reader = pages([true, true, false])
    expect(await readSearchPages(reader.readPage, () => true)).toBe(3)
    expect(reader.calls()).toBe(3)
  })

  it('reads no further page once told to stop (a new search, leaving Alla or the page)', async () => {
    const reader = pages([true])
    let left = 2
    expect(await readSearchPages(reader.readPage, () => left-- > 0)).toBe(2)
    expect(reader.calls()).toBe(2)
    const stopped = pages([true])
    expect(await readSearchPages(stopped.readPage, () => false)).toBe(0)
    expect(stopped.calls()).toBe(0)
  })
})

describe('skattekontoRowMatchesSearch', () => {
  const row = { transaktionstext: 'Debiterad preliminärskatt', transaktionsdatum: '2026-02-12', belopp_skatteverket: -4200 }

  it('finds a skattekonto row by its text, date and amount', () => {
    expect(skattekontoRowMatchesSearch(row, rowSearchQuery('PRELIMINÄR'))).toBe(true)
    expect(skattekontoRowMatchesSearch(row, rowSearchQuery('2026-02-12'))).toBe(true)
    expect(skattekontoRowMatchesSearch(row, rowSearchQuery('4200'))).toBe(true)
    expect(skattekontoRowMatchesSearch(row, rowSearchQuery('moms'))).toBe(false)
  })
})

describe('both views search through row-search', () => {
  const root = join(__dirname, '../../../..')
  const page = readFileSync(join(root, 'src/app/(dashboard)/transactions/page.tsx'), 'utf8')
  const history = readFileSync(join(root, 'src/components/transactions/TransactionHistoryList.tsx'), 'utf8')

  it('Att bokföra and Alla call the same matchers', () => {
    for (const source of [page, history]) {
      expect(source).toContain('rowSearchQuery(searchTerm)')
      expect(source).toContain('bankRowMatchesSearch(tx, query)')
      expect(source).toContain('skattekontoRowMatchesSearch(r, query)')
    }
    expect(history).not.toMatch(/description\.toLowerCase\(\)\.includes\(/)
  })

  it('"Sök i alla" reads pages through readSearchPages, and a new search, leaving Alla or the page ends it', () => {
    expect(page).toContain('async function loadMoreTransactions(): Promise<boolean>')
    expect(page).toContain('return txData.length >= PAGE_SIZE')
    expect(page).toContain('await readSearchPages(loadMoreTransactions, () => run === loadAllRunRef.current)')
    // The run counter moves (no further page) and the button is freed on every
    // change of the search or the view, and when the page unmounts.
    expect(page).toMatch(/runs\.current\+\+\s*setLoadingAll\(null\)\s*\}\s*\}, \[searchTerm, mode\]\)/)
    expect(page).toContain("loadingAll.term === searchTerm && mode === 'history'")
    expect(page).toContain('onLoadAll={loadAllTransactions}')
    expect(page).toContain('isLoadingAll={isLoadingAll}')
  })
})
