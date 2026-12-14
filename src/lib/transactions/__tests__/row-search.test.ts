import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { bankRowMatchesSearch, rowSearchQuery, skattekontoRowMatchesSearch } from '../row-search'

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

  it('"Sök i alla" pages until no page is left, and stops on a failed or stale page', () => {
    expect(page).toContain('async function loadMoreTransactions(): Promise<boolean>')
    expect(page).toContain('return txData.length >= PAGE_SIZE')
    expect(page).toContain('while (run === loadAllRunRef.current && (await loadMoreTransactions()))')
    expect(page).toContain('onLoadAll={loadAllTransactions}')
    expect(page).toContain('isLoadingAll={isLoadingAll}')
  })
})
