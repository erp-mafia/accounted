/**
 * Bankrader, "Alla": an unbooked transfer that repays a person's registered
 * utlägg to the öre (or Skatteverket's ROT/RUT payout) is confirmed in its own
 * dialog, as under Obokförda. That dialog books the transfer AND marks the
 * utlägg paid. The row's plain "Granska och bokför" opened the booking screen,
 * whose "Återbetalning av utlägg" template books the same 2820 / 1930 lines and
 * leaves the utlägg registered, so the Utlägg page kept asking for a payout
 * the bank had already made.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createElement, type ComponentProps } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { makeTransaction } from '@/tests/helpers'
import { BUTTON_LABEL_CLASS } from '../list-widths'

vi.mock('next-intl', () => {
  const t = (key: string) => key
  return { useTranslations: () => Object.assign(t, { has: () => true }), useLocale: () => 'sv' }
})

vi.mock('@/lib/hooks/use-can-write', () => ({ useCanWrite: () => ({ canWrite: true }) }))

const { default: TransactionHistoryList } = await import('../TransactionHistoryList')

type ListProps = ComponentProps<typeof TransactionHistoryList>
const noop = () => undefined

function allaRow(transaction: Record<string, unknown>): string {
  return renderToStaticMarkup(
    createElement(TransactionHistoryList, {
      transactions: [{ ...makeTransaction({ id: 'tx-1', amount: -1800, journal_entry_id: null, is_business: null }), ...transaction } as never],
      sourceFilter: 'all',
      sort: { column: 'date', direction: 'desc' },
      onSort: noop,
      filter: 'all',
      onFilterChange: noop,
      onOpenMatchDialog: noop,
      onOpenCategoryDialog: noop,
      onOpenBookingScreen: noop,
    } as ListProps),
  )
}

const expensePayout = { claimant_name: 'Maria Lindqvist' }

describe('Alla: a row that repays a registered utlägg', () => {
  it('names the repayment on its button, as under Obokförda, and not a plain Granska och bokför', () => {
    const html = allaRow({ potential_expense_payout: expensePayout })
    expect(html).toContain('match_expense_payout_btn')
    expect(html).not.toContain('review_and_book')
    // The long label gives way to the short word until the list has room for it.
    expect(html).toContain(`class="${BUTTON_LABEL_CLASS.long.short}">review<`)
    // The label names a person, so a session replay masks it inside the button's unmasked chrome.
    expect(html).toContain(`class="${BUTTON_LABEL_CLASS.long.whole}" data-ph-mask="">match_expense_payout_btn<`)
  })

  it('names a ROT/RUT payout the same way, one begäran or several', () => {
    const one = allaRow({ amount: 15000, potential_rot_rut_payout: { requests: [{ id: 'r1', name: 'Andersson' }] } })
    expect(one).toContain('match_rot_rut_payout_btn')
    // Its short word is Matcha, as under Obokförda: the payout is matched, not booked anew.
    expect(one).toContain(`class="${BUTTON_LABEL_CLASS.long.short}">match<`)
    expect(
      allaRow({ amount: 45000, potential_rot_rut_payout: { requests: [{ id: 'r1', name: 'A' }, { id: 'r2', name: 'B' }] } }),
    ).toContain('match_rot_rut_payout_set_btn')
  })

  it('opens the repayment in its own dialog, and every other unbooked row as before', () => {
    const src = readFileSync(join(__dirname, '../TransactionHistoryList.tsx'), 'utf8')
    const row = src.slice(src.indexOf('function BankHistoryRow'), src.indexOf('function SkattekontoHistoryRow'))
    expect(row).toContain('onClick={() => (repaymentLabel ? onOpenMatchDialog : (onOpenBookingScreen ?? onOpenCategoryDialog))(transaction)}')
    // The dialog is chosen the way the page's own match door chooses it.
    expect(row).toContain('suggestedMatchDialog(transaction)')
    // The matcher pairs on the amount alone: the menu keeps the booking screen for an unrelated transfer.
    expect(row).toContain('{showBookItem && (')
    expect(row).toContain('<DropdownMenuItem onSelect={() => (onOpenBookingScreen ?? onOpenCategoryDialog)(transaction)}>')
  })

  it('leaves a row without one, a booked row and an ignored row as they were', () => {
    expect(allaRow({})).toContain('review_and_book')
    const booked = allaRow({ potential_expense_payout: expensePayout, journal_entry_id: 'je-1', is_business: true })
    expect(booked).not.toContain('match_expense_payout_btn')
    const ignored = allaRow({ potential_expense_payout: expensePayout, is_ignored: true })
    expect(ignored).not.toContain('match_expense_payout_btn')
    const privateRow = allaRow({ potential_expense_payout: expensePayout, is_business: false })
    expect(privateRow).not.toContain('match_expense_payout_btn')
    // An invoice wins, as on the row's button under Obokförda: Alla keeps its badge and menu item for it.
    const invoice = allaRow({ amount: 500, potential_invoice: { id: 'i1', invoice_number: '1042' }, potential_expense_payout: expensePayout })
    expect(invoice).not.toContain('match_expense_payout_btn')
    expect(invoice).toContain('review_and_book')
  })
})
