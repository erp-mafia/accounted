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

const lines = [
  {
    date: '2026-01-02',
    voucher_series: 'A',
    voucher_number: 1,
    journal_entry_id: 'entry-1',
    description: 'Ingående balans',
    source_type: 'opening_balance',
    debit: 1000,
    credit: 0,
    balance: 1000,
  },
  {
    date: '2026-03-14',
    voucher_series: 'A',
    voucher_number: 12,
    journal_entry_id: 'entry-12',
    description: 'Bankkostnader',
    source_type: 'manual',
    debit: 0,
    credit: 1250.5,
    balance: -250.5,
  },
]

const renderView = (overrides: Partial<Parameters<typeof AccountHistoryView>[0]> = {}) =>
  renderToStaticMarkup(
    createElement(AccountHistoryView, {
      lines,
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
  it('lists the posted lines with their running saldo', () => {
    const html = plain(renderView())
    expect(html).toContain('Ingående balans')
    expect(html).toContain('Bankkostnader')
    expect(html).toContain('2026-03-14')
    expect(html).toContain('1 000,00')
    expect(html).toContain('1 250,50')
    expect(html).toContain('-250,50')
  })

  it('links every voucher in a new tab so the draft in the form stays', () => {
    const html = renderView()
    expect(html).toContain('href="/bookkeeping/entry-12"')
    expect(html).toContain('target="_blank"')
    expect(html).toContain('rel="noopener noreferrer"')
    expect(html).toContain('>A12</a>')
  })

  it('repeats the clicked saldo and links the account in the general ledger', () => {
    const html = renderView()
    expect(html).toContain('saldo_history_balance:')
    expect(html).toContain('/reports/huvudbok?account=1930&amp;from_date=2026-01-01&amp;to_date=2026-03-20')
    expect(html).toContain('saldo_history_open_ledger')
  })

  it('offers the next page only when the route says another one follows', () => {
    expect(renderView({ hasMore: true })).toContain('>load_more</button>')
    expect(renderView({ hasMore: false })).not.toContain('>load_more</button>')
  })

  it('says the account has no posted lines in the period', () => {
    const html = renderView({ lines: [] })
    expect(html).toContain('saldo_history_empty_title')
    expect(html).toContain('saldo_history_empty_description')
  })

  it('shows the load error with a retry when the first page fails', () => {
    const html = renderView({ lines: [], error: 'boom' })
    expect(html).toContain('role="alert"')
    expect(html).toContain('boom')
    expect(html).toContain('>retry</button>')
  })

  it('reads the account lines from the general-ledger lines route and keeps Enter inside the dialog', () => {
    const source = readFileSync(join(process.cwd(), 'src/components/bookkeeping/AccountHistoryDialog.tsx'), 'utf8')
    expect(source).toContain('accountHistoryLinesUrl(')
    expect(source).toContain('accountHistoryNextUrl(')
    expect(source).not.toContain("'/api/")
    expect(source).toMatch(/onKeyDown=\{\(e\) => \{\s*if \(e\.key === 'Enter'\) e\.stopPropagation\(\)\s*\}\}/)
  })
})
