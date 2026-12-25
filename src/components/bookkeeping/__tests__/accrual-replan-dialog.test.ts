/**
 * "Ändra periodisering" says what is left of the schedule as it opens, before
 * a new end date or day is chosen and the server's dry run has answered. It
 * said 0 kr until then.
 */
import { createElement, type ReactNode } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { renderInLocale, visibleText } from '@/tests/i18n-render'
import { computeInstallments } from '@/lib/bookkeeping/accruals/compute'

// The real dialog renders in a portal, which server markup leaves out.
vi.mock('@/components/ui/confirm-dialog', () => ({
  ConfirmDialog: ({ title, description, children }: { title: string; description?: ReactNode; children?: ReactNode }) =>
    createElement('div', null, createElement('h2', null, title), createElement('p', null, description), children),
}))
vi.mock('@/components/ui/use-toast', () => ({ useToast: () => ({ toast: () => {} }) }))

import { AccrualReplanDialog, type ReplannableSchedule } from '../AccrualReplanDialog'

/** 25 000 kr over twelve months, the first `posted` of them booked. */
function schedule(posted: number): ReplannableSchedule {
  return {
    id: 'schedule-1',
    status: 'active',
    direction: 'expense',
    balance_account: '1710',
    description: 'Lokalhyra',
    period_start: '2026-10-01',
    period_end: '2027-09-30',
    release_day: null,
    total_amount: 25000,
    installments: computeInstallments(25000, '2026-10-01', '2027-09-30').map((m, i) => ({
      status: i < posted ? ('posted' as const) : ('pending' as const),
      amount: m.amount,
    })),
  }
}

const textOf = (target: ReplannableSchedule | null, locale: 'sv' | 'en' = 'sv') =>
  visibleText(
    renderInLocale(createElement(AccrualReplanDialog, { schedule: target, onOpenChange: () => {}, onReplanned: () => {} }), locale),
  )

describe('AccrualReplanDialog, before a change is made', () => {
  it('says what the months not yet posted hold', () => {
    expect(textOf(schedule(1))).toContain(
      'Lokalhyra. Bokförda månader ligger kvar som de är. Det som återstår, 22 916,66 kr, fördelas lika på månaderna som inte är bokförda.',
    )
    expect(textOf(schedule(1), 'en')).toContain(
      'Lokalhyra. Booked months stay as they are. What remains, 22 916,66 kr, is split equally over the months not yet booked.',
    )
  })

  it('says the whole amount while no month is posted', () => {
    expect(textOf(schedule(0)).join('\n')).toContain('Det som återstår, 25 000 kr,')
  })

  it('names no amount once its schedule is gone, as it closes', () => {
    expect(textOf(null)).toEqual(['Ändra periodisering'])
  })
})
