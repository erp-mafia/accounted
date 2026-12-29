/**
 * The heads over the Inkorg's rows, Datum and Belopp as over Bankrader's:
 * each says which way the rows run on it now and is pressed to sort.
 */
import { afterEach, expect, it, vi } from 'vitest'
import { drawn } from '@/tests/drawn'
import { renderHook } from '@/tests/render-hook'

vi.mock('next-intl', () => {
  // The key stands for its text, followed by the values it is given.
  const t = (key: string, values?: object) => (values ? `${key} ${JSON.stringify(values)}` : key)
  return { useTranslations: () => t, useLocale: () => 'sv' }
})

import { SortButton } from '@/components/ui/dry-table'
import type { TxSort } from '@/lib/lists/list-sort'
import type { NextStepRow } from '@/lib/worklist/next-step-list'
import { DecisionList } from '../DecisionList'

afterEach(() => {
  vi.unstubAllGlobals()
})

const bankRow = (id: string): NextStepRow => ({
  key: `tx:${id}`, place: 'bokfor', date: '2026-12-10', name: `Rad ${id}`, figure: { kind: 'bank', amount: -100, currency: 'SEK' },
  overdue: false, exact: false, takenIn: [],
  subject: {
    kind: 'to_book',
    row: {
      key: `tx:${id}`, kind: 'bank', transactionId: id, skattekontoId: null, inboxItemId: null, date: '2026-12-10', name: `Rad ${id}`, amount: -100,
      currency: 'SEK', cashAccountId: 'ca-1', underlag: 'missing', foundKind: null, suggestion: null,
    },
  },
})

/** The heads as they are drawn over these rows. */
async function heads(rows: NextStepRow[], sort: TxSort | null, onSort: (column: string) => void = () => {}) {
  const nothing = () => {}
  const page = await renderHook(
    () =>
      DecisionList({
        list: { groups: [{ group: 'bokfor', rows: [bankRow('a'), bankRow('b')] }], onTheWay: [] }, rows, shown: 'bokfor', onShow: nothing,
        faceSources: { items: new Map(), questions: new Map(), proposals: new Map(), today: '2026-12-16' }, onOpen: nothing, search: '', onSearch: nothing,
        sort, onSort, proposalCount: 0, proposalsRead: 100, exactCount: 0, onPressExact: nothing, sources: [], source: null, onSource: nothing,
      }),
    undefined,
  )
  const buttons = drawn(page.current).filter((el) => el.type === SortButton)
  const drawnButtons = []
  for (const { props } of buttons) {
    const button = await renderHook(() => SortButton(props as Parameters<typeof SortButton>[0]), undefined)
    drawnButtons.push(drawn(button.current)[0]!.props)
    await button.unmount()
  }
  await page.unmount()
  return drawnButtons
}

it('say which column the rows run on, and which way', async () => {
  const names = async (sort: TxSort | null) => (await heads([bankRow('a')], sort)).map((button) => button['aria-label'])
  expect(await names({ column: 'date', direction: 'desc' })).toEqual(['sort_by_now {"column":"col_date","direction":"desc"}', 'sort_by {"column":"col_amount"}'])
  expect(await names({ column: 'amount', direction: 'asc' })).toEqual(['sort_by {"column":"col_date"}', 'sort_by_now {"column":"col_amount","direction":"asc"}'])
  expect(await names(null)).toEqual(['sort_by {"column":"col_date"}', 'sort_by {"column":"col_amount"}'])
})

it('sort by the one that is pressed', async () => {
  const pressed: string[] = []
  for (const button of await heads([bankRow('a')], null, (column) => pressed.push(column))) button.onClick({ shiftKey: false })
  expect(pressed).toEqual(['date', 'amount'])
})

it('are left out when a search found no row to sort', async () => {
  expect(await heads([], null)).toEqual([])
})
