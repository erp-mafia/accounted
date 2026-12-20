/**
 * "Granska förslag" under Bankrader: a suggested verifikat could only be
 * confirmed, swapped or rejected. Its number was plain text, so there was no
 * way to read what it books before confirming the link, and its date and the
 * match score shared one cell with the number.
 */
import { createElement, type ReactNode } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { makeTransaction } from '@/tests/helpers'
import { renderInLocale, visibleText } from '@/tests/i18n-render'
import type { TransactionWithInvoice } from '../transaction-types'

vi.mock('next/link', () => ({
  // prefetch is next/link's own prop, not an anchor attribute.
  default: ({ href, children, prefetch: _prefetch, ...rest }: { href: string; children: ReactNode; prefetch?: boolean }) =>
    createElement('a', { href, ...rest }, children),
}))

vi.mock('@/components/ui/viewer-lock', () => ({
  useViewerLock: () => ({ canWrite: true, lockedTitle: undefined }),
}))

const { SuggestionReviewList } = await import('../SuggestionReviewList')

const render = (item: TransactionWithInvoice) =>
  renderInLocale(
    createElement(SuggestionReviewList, {
      items: [item],
      onConfirm: async () => {},
      onReject: async () => {},
      onOpenMatchVoucher: () => {},
      onRerunMatching: async () => {},
      rerunning: false,
    }),
    'sv',
  )

/** The text a reader sees in each cell. */
const cells = (html: string, tag: 'th' | 'td') =>
  [...html.matchAll(new RegExp(`<${tag}[^>]*>(.*?)</${tag}>`, 'g'))].map((m) => visibleText(m[1]).join(' '))

const suggested: TransactionWithInvoice = {
  ...makeTransaction({ date: '2026-03-18', description: 'BANKGIRO INBET', amount: 500, journal_entry_id: null }),
  potential_match_confidence: 0.85,
  potential_voucher: {
    journal_entry_id: 'entry-1',
    voucher_series: 'A',
    voucher_number: 18,
    entry_date: '2026-03-16',
    description: 'Inbetalning',
  },
}

describe('SuggestionReviewList', () => {
  it('links the suggested verifikat, so it can be read before it is confirmed', () => {
    expect(render(suggested)).toMatch(/<a href="\/bookkeeping\/entry-1" aria-haspopup="dialog"[^>]*>A18<\/a>/)
  })

  it('gives the verifikat, its date and the match score a column each', () => {
    const html = render(suggested)
    expect(cells(html, 'th').slice(3, 6)).toEqual(['Föreslaget verifikat', 'Verifikatdatum', 'Matchning'])
    expect(cells(html, 'td').slice(3, 6)).toEqual(['A18', '2026-03-16', '85 %'])
  })

  it('leaves the score empty when the suggestion has none', () => {
    expect(cells(render({ ...suggested, potential_match_confidence: null }), 'td')[5]).toBe('')
  })

  it('says a suggestion is gone across the three columns, with no link', () => {
    const html = render({ ...suggested, potential_voucher: undefined })
    expect(html).toMatch(/<td colSpan="3"[^>]*>Förslaget är inte längre giltigt<\/td>/)
    expect(html).not.toContain('<a ')
  })
})
