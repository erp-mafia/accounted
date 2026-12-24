/**
 * A bank row linked to many verifikat (a payout that settles one per sale)
 * names the first MAX_LISTED_ROW_VOUCHERS of them and says there are more, so
 * one row does not fill the list.
 */
import { describe, expect, it, vi } from 'vitest'
import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { MAX_LISTED_ROW_VOUCHERS } from '@/lib/reconciliation/limits'
import { makeTransaction } from '@/tests/helpers'

vi.mock('next-intl', () => {
  const t = (key: string) => key
  return { useTranslations: () => Object.assign(t, { has: () => true }) }
})
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) =>
    createElement('a', { href, ...rest }, children),
}))
vi.mock('@/lib/hooks/use-can-write', () => ({ useCanWrite: () => ({ canWrite: false }) }))

const { default: TransactionHistoryList } = await import('../TransactionHistoryList')

function render(vouchers: number) {
  const transaction = {
    ...makeTransaction({ journal_entry_id: null }),
    transaction_voucher_links: Array.from({ length: vouchers }, (_, i) => ({
      journal_entry_id: `entry-${i + 1}`,
      role: 'bank_line',
      journal_entry: { voucher_series: 'V', voucher_number: i + 1 },
    })),
  }
  return renderToStaticMarkup(
    createElement(TransactionHistoryList, {
      transactions: [transaction],
      sourceFilter: 'all',
      sort: { column: 'date', direction: 'desc' },
      onSort: () => undefined,
      filter: 'all',
      onFilterChange: () => undefined,
      onUnignore: () => undefined,
      onOpenMatchDialog: () => undefined,
      onOpenCategoryDialog: () => undefined,
    }),
  )
}

const named = (html: string) => html.match(/>V\d+</g) ?? []

describe('the verifikat a split row names in the list', () => {
  it('names every one up to the cap', () => {
    const html = render(MAX_LISTED_ROW_VOUCHERS)
    expect(named(html)).toHaveLength(MAX_LISTED_ROW_VOUCHERS)
    expect(html).not.toContain('more_vouchers')
  })

  it('stops at the cap and says there are more', () => {
    const html = render(MAX_LISTED_ROW_VOUCHERS + 1)
    expect(named(html)).toHaveLength(MAX_LISTED_ROW_VOUCHERS)
    expect(html).toContain('more_vouchers')
  })
})
