import { describe, it, expect, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { NextIntlClientProvider } from 'next-intl'
import sv from '@/messages/sv.json'

vi.mock('@/lib/reference-data/hooks', () => ({ useAccounts: () => ({ accounts: [] }) }))
vi.mock('@/lib/bookkeeping/use-bas-reference', () => ({ useBasReference: () => undefined }))

import { VoucherLinesTable } from '../VoucherLinesTable'

const LINES = [
  { account_number: '8400', debit_amount: 100, credit_amount: 0 },
  { account_number: '2893', debit_amount: 0, credit_amount: 100 },
]

function render(accountHref?: (account: string) => string) {
  return renderToStaticMarkup(
    // The provider's props type asks for children, which createElement takes
    // as its third argument; the cast is the one the other provider tests use.
    createElement(
      NextIntlClientProvider,
      { locale: 'sv', messages: sv, timeZone: 'Europe/Stockholm' } as never,
      createElement(VoucherLinesTable, {
        lines: LINES,
        accountNames: { '8400': 'Räntekostnader', '2893': 'Skulder till närstående' },
        accountHref,
      }),
    ),
  )
}

describe('VoucherLinesTable account links', () => {
  it('links each account, number and name, where the caller says it opens', () => {
    const html = render((account) => `/reports/huvudbok?account=${account}`)
    expect(html).toContain('href="/reports/huvudbok?account=8400"')
    expect(html).toContain('href="/reports/huvudbok?account=2893"')
    expect(html).toMatch(/<a [^>]*account=8400[^>]*>.*8400.*Räntekostnader.*<\/a>/)
  })

  it('links nothing on a surface that gives no destination', () => {
    expect(render()).not.toContain('<a ')
  })
})
