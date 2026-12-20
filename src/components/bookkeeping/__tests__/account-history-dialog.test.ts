import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'

vi.mock('next-intl', () => {
  const t = (key: string, values?: Record<string, unknown>) =>
    values ? `${key}:${JSON.stringify(values)}` : key
  return { useTranslations: () => Object.assign(t, { has: () => true }) }
})

const { AccountHistoryView } = await import('../AccountHistoryDialog')

const line = (index: number) => ({
  date: index === 0 ? '2026-03-14' : '2026-01-02',
  voucher_series: 'A',
  voucher_number: index === 0 ? 12 : 1,
  journal_entry_id: `entry-${index}`,
  description: index === 0 ? 'Bankkostnader' : 'Ingående balans',
  source_type: 'manual',
  debit: index === 0 ? 0 : 1000,
  credit: index === 0 ? 1250.5 : 0,
  balance: index === 0 ? -250.5 : 1000,
})

/** Newest first, as the lines route returns it for the dialog. */
const lines = [line(0), line(1)]

const renderView = (overrides: Partial<Parameters<typeof AccountHistoryView>[0]> = {}) =>
  renderToStaticMarkup(
    createElement(AccountHistoryView, {
      lines,
      total: lines.length,
      loading: false,
      error: null,
      hasMore: false,
      balance: -250.5,
      toDate: '2026-03-20',
      ledgerHref: '/reports/huvudbok?account=1930&from_date=2026-01-01&to_date=2026-03-20',
      onRetry: () => undefined,
      onLoadMore: () => undefined,
      ...overrides,
    }),
  )

/** Intl sv-SE groups thousands with a no-break space and writes minus as U+2212. */
const plain = (html: string) => html.replace(/[\u00a0\u202f]/g, ' ').replace(/\u2212/g, '-')

describe('AccountHistoryView', () => {
  it('lists the posted lines newest first with the saldo after each', () => {
    const html = plain(renderView())
    expect(html.indexOf('Bankkostnader')).toBeLessThan(html.indexOf('Ingående balans'))
    expect(html).toContain('2026-03-14')
    expect(html).toContain('1 000,00')
    expect(html).toContain('1 250,50')
    expect(html).toContain('-250,50')
  })

  it('links every voucher in a new tab so the draft in the form stays', () => {
    const html = renderView()
    expect(html).toContain('href="/bookkeeping/entry-0"')
    expect(html).toContain('target="_blank"')
    expect(html).toContain('rel="noopener noreferrer"')
    expect(html).toContain('>A12</a>')
  })

  it('keeps the links out of session replay: their hrefs carry the entry id and account window', () => {
    const html = renderView()
    expect(html).toContain('class="ph-no-capture text-foreground')
    expect(html).toContain('class="ph-no-capture ')
    const voucherLinks = html.split('<a ').filter((tag) => tag.includes('/bookkeeping/entry-'))
    expect(voucherLinks.length).toBeGreaterThan(0)
    for (const link of voucherLinks) expect(link).toContain('ph-no-capture')
    const ledgerLink = html.split('<a ').find((tag) => tag.includes('/reports/huvudbok'))
    expect(ledgerLink).toContain('ph-no-capture')
  })

  it('masks the cutoff dates and counts the reveal from the loaded rows', () => {
    const empty = renderView({ lines: [], total: 0 })
    expect(empty).toContain('saldo_history_empty_description')
    expect(empty).toMatch(/<span data-ph-mask="">[^<]*saldo_history_empty_description/)
    const source = readFileSync(
      join(process.cwd(), 'src/components/bookkeeping/AccountHistoryDialog.tsx'),
      'utf8',
    )
    expect(source).toContain('<DialogDescription data-ph-mask="">')
    expect(source).toContain('accountHistoryRevealMore(count, lines.length)')
  })

  it('repeats the form saldo and links the account in the general ledger', () => {
    const html = renderView()
    expect(html).toContain('saldo_history_balance:')
    expect(html).toContain('/reports/huvudbok?account=1930&amp;from_date=2026-01-01&amp;to_date=2026-03-20')
    expect(html).toContain('saldo_history_open_ledger')
  })

  it('hides the Huvudbok link for a period that has not started, keeping the saldo', () => {
    const html = renderView({ ledgerHref: null })
    expect(html).toContain('saldo_history_balance:')
    expect(html).not.toContain('/reports/huvudbok')
    expect(html).not.toContain('saldo_history_open_ledger')
  })

  it('shows only the newest 100 rows first and offers the rest by count', () => {
    const many = Array.from({ length: 150 }, (_, i) => ({ ...line(i), journal_entry_id: `entry-${i}` }))
    const html = renderView({ lines: many, total: 150 })
    expect(html.split('href="/bookkeeping/').length - 1).toBe(100)
    expect(html).toContain('load_more:{&quot;shown&quot;:100,&quot;total&quot;:150}')
  })

  it('offers the next page only when the route says another one follows', () => {
    const withMore = renderView({ hasMore: true, total: 3 })
    expect(withMore).toContain('load_more:{&quot;shown&quot;:2,&quot;total&quot;:3}')
    expect(renderView({ hasMore: false, total: 2 })).not.toContain('load_more:')
  })

  it('keeps the list in its own scroll area under a sticky column head', () => {
    const html = renderView()
    expect(html).toContain('flex min-h-0 flex-1 flex-col')
    expect(html).toContain('min-h-0 flex-1 overflow-y-auto')
    expect(html).toContain('[&amp;_th]:sticky')
    expect(html).toContain('[&amp;_th]:bg-popover')
  })

  it('says the account has no posted lines in the period and keeps the footer', () => {
    const html = renderView({ lines: [], total: 0 })
    expect(html).toContain('saldo_history_empty_title')
    expect(html).toContain('saldo_history_empty_description')
    expect(html).toContain('saldo_history_balance:')
    expect(html).toContain('saldo_history_open_ledger')
    expect(html).toContain('/reports/huvudbok?account=1930&amp;from_date=2026-01-01&amp;to_date=2026-03-20')
  })

  it('keeps the footer while the first page loads', () => {
    const html = renderView({ lines: [], total: 0, loading: true })
    expect(html).toContain('saldo_history_balance:')
    expect(html).toContain('saldo_history_open_ledger')
  })

  it('shows the load error with a retry when the first page fails, keeping the footer', () => {
    const html = renderView({ lines: [], total: 0, error: 'boom' })
    expect(html).toContain('role="alert"')
    expect(html).toContain('boom')
    expect(html).toContain('>retry</button>')
    expect(html).toContain('saldo_history_balance:')
    expect(html).toContain('saldo_history_open_ledger')
  })

  it('reads the account lines from the general-ledger lines route and keeps Enter inside the dialog', () => {
    const source = readFileSync(join(process.cwd(), 'src/components/bookkeeping/AccountHistoryDialog.tsx'), 'utf8')
    expect(source).toContain('accountHistoryLinesUrl(')
    expect(source).toContain('accountHistoryNextUrl(')
    expect(source).toContain('sameSnapshot: accountHistorySameSnapshot')
    expect(source).not.toContain("'/api/")
    expect(source).toMatch(/onKeyDown=\{\(e\) => \{\s*if \(e\.key === 'Enter'\) e\.stopPropagation\(\)\s*\}\}/)
    // Fixed header over the scrolling list, so the account name stays in view.
    expect(source).toContain('className="flex flex-col overflow-hidden"')
    expect(source).toContain('<DialogHeader className="shrink-0">')
  })
})
