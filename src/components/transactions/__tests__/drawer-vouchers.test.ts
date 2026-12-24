/**
 * The drawer names as many of a split row's verifikat as the list does
 * (history-row-vouchers.test.ts), and says there are more.
 */
import { afterAll, describe, expect, it, vi } from 'vitest'
import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { MAX_LISTED_ROW_VOUCHERS } from '@/lib/reconciliation/limits'
import { makeTransaction } from '@/tests/helpers'

vi.mock('next-intl', () => {
  const t = (key: string) => key
  return { useTranslations: () => Object.assign(t, { has: () => true }), useLocale: () => 'sv' }
})
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) =>
    createElement('a', { href, ...rest }, children),
}))
vi.mock('swr', () => ({ default: () => ({ data: undefined }) }))
vi.mock('react-dom', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-dom')>()),
  createPortal: (children: ReactNode) => children,
}))
vi.stubGlobal('document', { body: {} })
afterAll(() => vi.unstubAllGlobals())

const { TransactionDrawer } = await import('../TransactionDrawer')

function render(vouchers: number) {
  return renderToStaticMarkup(
    createElement(TransactionDrawer, {
      transaction: {
        ...makeTransaction({ journal_entry_id: null }),
        transaction_voucher_links: Array.from({ length: vouchers }, (_, i) => ({
          journal_entry_id: `entry-${i + 1}`,
          role: 'bank_line',
          journal_entry: { voucher_series: 'V', voucher_number: i + 1 },
        })),
      },
      accountLabel: null,
      categoryLabel: null,
      primaryLabel: 'book',
      onPrimary: () => undefined,
      onOpenCategory: () => undefined,
      actions: [],
      methodLabel: null,
      originalName: null,
      isPreMigration: false,
      processing: false,
      onClose: () => undefined,
    } as never),
  )
}

const named = (html: string) => html.match(/>V\d+</g) ?? []

describe('the verifikat a split row names in the drawer', () => {
  it('names every one up to the cap', () => {
    const html = render(MAX_LISTED_ROW_VOUCHERS)
    expect(named(html)).toHaveLength(MAX_LISTED_ROW_VOUCHERS)
    expect(html).not.toContain('drawer_more_vouchers')
  })

  it('stops at the cap and says there are more', () => {
    const html = render(MAX_LISTED_ROW_VOUCHERS + 1)
    expect(named(html)).toHaveLength(MAX_LISTED_ROW_VOUCHERS)
    expect(html).toContain('drawer_more_vouchers')
  })
})
