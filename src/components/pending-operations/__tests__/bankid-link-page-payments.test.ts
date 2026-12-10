/**
 * The page a person opens from the BankID link of draft bank payments to an
 * account nobody confirmed (approve_payment_orders_new_payee), rendered under
 * both catalogues: each payee with the account (a supplier's in full, an
 * employee's masked, with where Accounted shows the whole number), why a person
 * approves it, the amount, the day and the paying account, before they
 * approve or reject with BankID.
 */
import { describe, expect, it } from 'vitest'
import { createElement } from 'react'
import { looksSwedish } from '@/scripts/checks/swedish-ui-literal.mjs'
import { renderInLocale, visibleText } from '@/tests/i18n-render'
import { formatCurrency } from '@/lib/utils'
import type { PaymentsLinkPageData } from '@/lib/pending-operations/bankid-link/subject'
import { BankIdLinkPage } from '../BankIdLinkPage'

const payment = (id: string, name: string, account: string, reason: 'new_account' | 'changed_account' | 'first_salary', amount: number, extra: Partial<PaymentsLinkPageData['payments'][number]> = {}) => ({
  payment_order_id: id,
  payee_name: name,
  payee_account: account,
  account_in_full: true,
  reason,
  amount,
  currency: 'SEK',
  execution_date: '2026-12-11',
  invoice_number: null,
  paying_account: { name: 'Main account', bank_name: 'SEB', iban: 'SE45 **** 7466' },
  paying_account_ordinal: null,
  ...extra,
})

// English-neutral names and made-up accounts, so whatever reads as Swedish is the page's.
const DATA: PaymentsLinkPageData = {
  kind: 'payment_orders',
  company_name: 'Example Holding Ltd',
  logo_url: null,
  platform_name: 'Accounted',
  proposed_by: { actor_type: 'mcp_oauth', actor_label: 'Claude', person_name: null },
  proposed_at: '2026-12-08T09:00:00.000Z',
  expires_at: '2026-12-12T09:00:00.000Z',
  state: 'open',
  closed_reason: null,
  decision: null,
  last_error_code: null,
  payments: [
    payment('55555555-5555-4555-8555-555555555551', 'Northwind Traders', 'BG 9020-0007', 'changed_account', 12500, { invoice_number: 'INV-7' }),
    // An employee's account arrives masked (describeBankIdLink): only Att göra shows it in full, to whoever may decide it.
    payment('55555555-5555-4555-8555-555555555552', 'Alex Example', '6000-****6789', 'first_salary', 28000, { account_in_full: false }),
  ],
  // Both payments are paid from the same cash account (describeBankIdLink decides it: namePayingAccounts).
  paying_account_shared: true,
  total_amount: 40500,
  currency: 'SEK',
}

const html = (locale: 'sv' | 'en', data: PaymentsLinkPageData = DATA) => renderInLocale(createElement(BankIdLinkPage, { token: 'token', initial: data }), locale)
const money = (amount: number) => formatCurrency(amount, 'SEK').replace(/\s+/g, ' ')

describe('the BankID link page of payments to an account nobody confirmed', () => {
  it('shows each payee with the account in full, why a person approves it, the amount, the day, the paying account and the total', () => {
    for (const locale of ['sv', 'en'] as const) {
      const text = visibleText(html(locale)).join(' | ')
      for (const shown of ['Northwind Traders', 'BG 9020-0007', 'Alex Example', '6000-****6789', 'INV-7', 'Main account SEB SE45 **** 7466']) {
        expect(text).toContain(shown)
      }
      expect(text).toContain(money(12500))
      expect(text).toContain(money(28000))
      expect(text).toContain(money(40500))
      expect(text).toContain(locale === 'sv' ? 'Första lönen till kontot' : 'First salary to this account')
    }
  })

  it('says where the whole number of a masked account is shown, and nothing for an account shown whole', () => {
    for (const locale of ['sv', 'en'] as const) {
      const hint =
        locale === 'sv'
          ? 'Hela kontonumret visas i Accounted under Att göra för den som får godkänna'
          : 'The whole account number is shown in Accounted under To do to those who may approve'
      const text = visibleText(html(locale))
      expect(text.filter((line) => line === hint)).toHaveLength(1)
      expect(text.indexOf(hint)).toBeGreaterThan(text.indexOf('6000-****6789'))
      expect(visibleText(html(locale, { ...DATA, payments: [DATA.payments[0]!] }))).not.toContain(hint)
    }
  })

  it('names one paying account once, below the list', () => {
    const text = visibleText(html('en')).join(' | ')
    expect(text).toContain('Paid from | Main account SEB SE45 **** 7466')
    expect(text).not.toContain('from Main account')
  })

  it('names the paying account on each payment when they are paid from more than one', () => {
    const data = {
      ...DATA,
      paying_account_shared: false,
      payments: [DATA.payments[0]!, { ...DATA.payments[1]!, paying_account: { name: 'Payroll account', bank_name: 'SEB', iban: 'SE45 **** 7466' } }],
    }
    const text = visibleText(html('en', data)).join(' | ')
    expect(text).toContain('from Main account SEB SE45 **** 7466')
    expect(text).toContain('from Payroll account SEB SE45 **** 7466')
    expect(text).not.toContain('Paid from')
  })

  it('names two accounts that read alike on each payment by the numbers the server gives, never as one, in both languages', () => {
    // As describeBankIdLink sends two distinct accounts with the same name, bank and last four: masked, numbered by first appearance.
    const alike = { name: 'Main account', bank_name: 'SEB', iban: 'SE45 **** 7466' }
    const data = {
      ...DATA,
      paying_account_shared: false,
      payments: DATA.payments.map((p, i) => ({ ...p, paying_account: alike, paying_account_ordinal: i + 1 })),
    }
    const en = visibleText(html('en', data)).join(' | ')
    expect(en).toContain('from Main account SEB SE45 **** 7466, account 1')
    expect(en).toContain('from Main account SEB SE45 **** 7466, account 2')
    expect(en).not.toContain('Paid from')
    const sv = visibleText(html('sv', data)).join(' | ')
    expect(sv).toContain('från Main account SEB SE45 **** 7466, konto 1')
    expect(sv).toContain('från Main account SEB SE45 **** 7466, konto 2')
    expect(sv).not.toContain('Betalas från')
  })

  it('numbers two accounts whose payments state no IBAN the same way, by name alone', () => {
    const unnamed = { name: 'Main account', bank_name: 'SEB', iban: null }
    const data = {
      ...DATA,
      paying_account_shared: false,
      payments: DATA.payments.map((p, i) => ({ ...p, paying_account: unnamed, paying_account_ordinal: i + 1 })),
    }
    const text = visibleText(html('en', data)).join(' | ')
    expect(text).toContain('from Main account SEB, account 1')
    expect(text).toContain('from Main account SEB, account 2')
  })

  it('keeps the payments, and a payee named in the heading, out of session replays', () => {
    const page = html('en', { ...DATA, payments: [DATA.payments[1]!] })
    expect(page).toMatch(/<ul[^>]*data-ph-mask=""[^>]*>[\s\S]*6000-\*\*\*\*6789/)
    expect(page).toMatch(/<span data-ph-mask="">[^<]*Alex Example/)
  })

  it('reads nothing Swedish under the English catalogue but the data it shows', () => {
    expect(visibleText(html('en')).filter((text) => looksSwedish(text))).toEqual([])
  })

  it('says a proposal that changed since it was made cannot be approved here', () => {
    for (const locale of ['sv', 'en'] as const) {
      const text = visibleText(html(locale, { ...DATA, state: 'closed', closed_reason: 'changed' })).join(' | ')
      expect(text).toContain(locale === 'sv' ? 'Förslaget har ändrats' : 'The proposal has changed')
    }
  })
})
