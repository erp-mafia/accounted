import { createElement } from 'react'
import { describe, expect, it } from 'vitest'
import { renderInLocale, visibleText } from '@/tests/i18n-render'
import type { ReconciliationItem } from '@/lib/reconciliation/schemas'
import { PairRow, type PairRowProps } from '../ReconciliationPairs'

const noop = () => undefined

/** A row with nothing in the books yet, as Avstämning lists it. */
function openRow(item_type: 'skattekonto_transaction' | 'transaction', locale: 'sv' | 'en'): string[] {
  const item: ReconciliationItem = {
    item_id: 'row-1',
    item_type,
    side: 'external',
    bucket: 'unmatched_external',
    date: '2026-11-12',
    description: 'Omprövad avgift',
    amount: -400,
    currency: 'SEK',
    actions: ['book', 'match', 'ignore'],
  }
  const props: PairRowProps = {
    item,
    isSkv: item_type === 'skattekonto_transaction',
    sourceLabel: 'Skatteverket',
    currency: 'SEK',
    busy: false,
    anyBusy: false,
    onMatch: noop,
    onUnmatch: noop,
    onIgnore: noop,
    onUnignore: noop,
    onBook: noop,
    moveTargets: [],
    onMove: noop,
  }
  return visibleText(renderInLocale(createElement(PairRow, props), locale))
}

describe('the button that opens an unbooked row in Avstämning', () => {
  it.each(['skattekonto_transaction', 'transaction'] as const)('says of a %s row that it opens it to look through', (type) => {
    expect(openRow(type, 'sv')).toContain('Granska och bokför')
    expect(openRow(type, 'sv')).not.toContain('Bokför')
    expect(openRow(type, 'en')).toContain('Review and book')
  })
})
