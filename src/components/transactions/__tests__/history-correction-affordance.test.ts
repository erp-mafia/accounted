/**
 * "Skapa ändringsverifikation" in the Alla list's row menu. The affordance
 * owns the correction dialog, and it used to render inside the menu content,
 * which unmounts the moment an item is selected: the fetch then resolved into
 * an unmounted component and the dialog never opened. It must wrap the whole
 * menu so it is mounted while the menu is closed.
 */
import { describe, expect, it, vi, beforeEach } from 'vitest'
import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { makeTransaction } from '@/tests/helpers'

vi.mock('next-intl', () => {
  const t = (key: string) => key
  return { useTranslations: () => Object.assign(t, { has: () => true }) }
})

vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) =>
    createElement('a', { href, ...rest }, children),
}))

const canWrite = { value: true }
vi.mock('@/lib/hooks/use-can-write', () => ({ useCanWrite: () => ({ canWrite: canWrite.value }) }))

const mounted: string[] = []
vi.mock('@/components/bookkeeping/CorrectionAffordance', () => ({
  default: ({
    journalEntryId,
    children,
  }: {
    journalEntryId: string
    children: (args: { open: () => void; isLoading: boolean }) => ReactNode
  }) => {
    mounted.push(journalEntryId)
    return createElement('div', { 'data-correction': journalEntryId }, children({ open: () => undefined, isLoading: false }))
  },
}))

const { default: TransactionHistoryList } = await import('../TransactionHistoryList')

function render(
  transaction: ReturnType<typeof makeTransaction>,
  filter: 'all' | 'business' | 'private' | 'ignored' = 'all',
) {
  return renderToStaticMarkup(
    createElement(TransactionHistoryList, {
      transactions: [{ ...transaction }],
      sourceFilter: 'all',
      sort: { column: 'date', direction: 'desc' },
      onSort: () => undefined,
      filter,
      onFilterChange: () => undefined,
      onUnignore: () => undefined,
      onOpenMatchDialog: () => undefined,
      onOpenCategoryDialog: () => undefined,
    }),
  )
}

describe('TransactionHistoryList correction affordance', () => {
  beforeEach(() => {
    mounted.length = 0
    canWrite.value = true
  })

  it('mounts the affordance around the closed row menu of a booked row', () => {
    const html = render(makeTransaction({ id: 'tx-1', journal_entry_id: 'je-1', is_business: true, category: 'expense_other' }))
    expect(mounted).toEqual(['je-1'])
    // The menu trigger sits inside the affordance, so the dialog outlives the menu content.
    expect(html).toMatch(/data-correction="je-1"[^]*aria-label="Fler alternativ"/)
  })

  it('leaves an unbooked row without the affordance', () => {
    render(makeTransaction({ id: 'tx-2', journal_entry_id: null, is_business: null }))
    expect(mounted).toEqual([])
  })

  it('leaves a viewer without the affordance', () => {
    canWrite.value = false
    render(makeTransaction({ id: 'tx-3', journal_entry_id: 'je-3', is_business: true, category: 'expense_other' }))
    expect(mounted).toEqual([])
  })
})

// crm#1612: a migrated row the user ignored showed under Alla as unbooked with
// Bokför, so nothing told them it was the ignored one or how to restore it.
describe('TransactionHistoryList ignored row', () => {
  const ignored = () =>
    makeTransaction({ id: 'tx-ign', journal_entry_id: null, is_business: null, is_ignored: true })

  beforeEach(() => {
    canWrite.value = true
  })

  it('says Ignorerad and offers Återställ instead of Bokför', () => {
    const html = render(ignored())
    expect(html).toContain('ignored_badge')
    expect(html).toContain('>unignore<')
    expect(html).not.toContain('>review_and_book<')
  })

  it('shows under the Ignorerade chip, and an ordinary unbooked row does not', () => {
    expect(render(ignored(), 'ignored')).toContain('data-tx-id="tx-ign"')
    const pending = makeTransaction({ id: 'tx-pend', journal_entry_id: null, is_business: null, is_ignored: false })
    expect(render(pending, 'ignored')).not.toContain('data-tx-id="tx-pend"')
    // The button opens the booking screen or the picker, so it is not a bare Bokför.
    expect(render(pending)).toContain('>review_and_book<')
    expect(render(pending)).not.toContain('>book<')
  })

  it('drops Ladda fler under Ignorerade, where every ignored row is already loaded', () => {
    const withMore = (filter: 'all' | 'ignored') =>
      renderToStaticMarkup(
        createElement(TransactionHistoryList, {
          transactions: [ignored()],
          sourceFilter: 'all',
          sort: { column: 'date', direction: 'desc' },
          onSort: () => undefined,
          filter,
          onFilterChange: () => undefined,
          onOpenMatchDialog: () => undefined,
          onOpenCategoryDialog: () => undefined,
          hasMore: true,
          onLoadMore: () => undefined,
        }),
      )
    expect(withMore('all')).toContain('load_more')
    expect(withMore('ignored')).not.toContain('load_more')
  })

  it('keeps Ladda fler out of a search, where Sök i alla takes its place', () => {
    const html = renderToStaticMarkup(
      createElement(TransactionHistoryList, {
        transactions: [makeTransaction({ id: 'tx-s', journal_entry_id: 'je-s', is_business: true })],
        sourceFilter: 'all',
        sort: { column: 'date', direction: 'desc' },
        onSort: () => undefined,
        filter: 'all',
        onFilterChange: () => undefined,
        onOpenMatchDialog: () => undefined,
        onOpenCategoryDialog: () => undefined,
        searchTerm: 'ica',
        hasMore: true,
        onLoadMore: () => undefined,
        onLoadAll: () => undefined,
      }),
    )
    expect(html).not.toContain('>load_more<')
    expect(html).toContain('search_all')
  })

  it('offers a viewer no Återställ', () => {
    canWrite.value = false
    const html = render(ignored())
    expect(html).toContain('ignored_badge')
    expect(html).not.toContain('>unignore<')
  })
})

// A search in Alla reads only the rows loaded so far: it must never say that
// nothing matches about rows it has not read, and it finds a row by its date
// and amount as Att bokföra does.
describe('TransactionHistoryList search over a partly loaded year', () => {
  const booked = makeTransaction({
    id: 'tx-old',
    journal_entry_id: 'je-old',
    is_business: true,
    category: 'expense_other',
    description: 'SPOTIFY AB',
    date: '2026-03-15',
    amount: -1250.5,
  })

  const search = (
    searchTerm: string,
    extra: { hasMore?: boolean; filter?: 'all' | 'ignored'; loadMoreFailed?: boolean; isLoadingAll?: boolean } = {},
  ) =>
    renderToStaticMarkup(
      createElement(TransactionHistoryList, {
        transactions: [{ ...booked }],
        sourceFilter: 'all',
        sort: { column: 'date', direction: 'desc' },
        onSort: () => undefined,
        filter: extra.filter ?? 'all',
        onFilterChange: () => undefined,
        onOpenMatchDialog: () => undefined,
        onOpenCategoryDialog: () => undefined,
        searchTerm,
        onClearSearch: () => undefined,
        hasMore: extra.hasMore ?? true,
        loadMoreFailed: extra.loadMoreFailed,
        onLoadMore: () => undefined,
        onLoadAll: () => undefined,
        isLoadingAll: extra.isLoadingAll,
      }),
    )

  beforeEach(() => {
    canWrite.value = true
  })

  it('says what it covered and offers Sök i alla instead of "nothing matches"', () => {
    const html = search('ica')
    expect(html).toContain('search_partial_none')
    expect(html).toContain('search_all')
    expect(html).toContain('clear_search')
    expect(html).not.toContain('empty_search')
  })

  it('says the same under its hits, where Ladda fler stood', () => {
    const html = search('spotify')
    expect(html).toContain('data-tx-id="tx-old"')
    expect(html).toContain('search_partial')
    expect(html).not.toContain('search_partial_none')
    expect(html).toContain('search_all')
  })

  it('finds a booked row by its date and by its amount', () => {
    expect(search('2026-03', { hasMore: false })).toContain('data-tx-id="tx-old"')
    expect(search('1250', { hasMore: false })).toContain('data-tx-id="tx-old"')
  })

  it('says nothing matches once every row is loaded', () => {
    const html = search('ica', { hasMore: false })
    expect(html).toContain('empty_search')
    expect(html).not.toContain('search_all')
  })

  it('stays out of Ignorerade, where every ignored row is already loaded', () => {
    expect(search('ica', { filter: 'ignored' })).not.toContain('search_all')
  })

  it('shows its run as busy, and a failed page as a retry', () => {
    expect(search('ica', { isLoadingAll: true })).toContain('aria-busy="true"')
    const failed = search('ica', { loadMoreFailed: true })
    expect(failed).toContain('load_more_failed')
    expect(failed).toContain('retry')
  })
})
