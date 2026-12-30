import { createElement, type ReactNode } from 'react'
import { describe, expect, it } from 'vitest'
import { renderInLocale, visibleText } from '@/tests/i18n-render'
import { DUPLICATE_CHECK_FAILED_WARNING } from '@/lib/transactions/duplicate-check-warning'
import type { PendingOperation } from '@/types'
import { approvedToast } from '../approval-outcome'

const op = { id: 'op-1', operation_type: 'match_ready_supplier_payments', preview_data: {} } as unknown as PendingOperation
const t = (key: string) => key
const text = (description: ReactNode) => visibleText(renderInLocale(createElement('div', null, description), 'sv')).join(' ')

describe('approvedToast', () => {
  it('says that the duplicate check could not be made, in the reader\'s language', () => {
    const data = { matched_count: 3, warnings: [DUPLICATE_CHECK_FAILED_WARNING] } as never
    const sv = approvedToast(op, data, t, 'sv')
    expect(sv).toMatchObject({ title: 'bulk_done_title', variant: 'destructive' })
    expect(text(sv!.description)).toBe(DUPLICATE_CHECK_FAILED_WARNING.message_sv)
    expect(text(approvedToast(op, data, t, 'en')!.description)).toBe(DUPLICATE_CHECK_FAILED_WARNING.message_en)
  })

  it('is silent for an approval with nothing left, and for a warning the card already showed', () => {
    expect(approvedToast(op, { matched_count: 3 } as never, t, 'sv')).toBeNull()
    expect(approvedToast(op, null, t, 'sv')).toBeNull()
    const shown = { warnings: [{ code: 'SI_BANK_PAYMENT_CHECK_FAILED', message_sv: 'sv', message_en: 'en' }] } as never
    expect(approvedToast(op, shown, t, 'sv')).toBeNull()
  })
})
