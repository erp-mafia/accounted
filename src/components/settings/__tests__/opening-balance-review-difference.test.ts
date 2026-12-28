import { afterEach, expect, it, vi } from 'vitest'
import { drawn, json, press, textOf, type Page } from '@/tests/drawn'
import { renderHook } from '@/tests/render-hook'
import type { FiscalPeriod } from '@/types'

vi.mock('next-intl', () => {
  const t = (key: string, values?: Record<string, unknown>) => (values?.voucher ? `${key} ${values.voucher}` : key)
  return { useTranslations: () => t, useLocale: () => 'sv' }
})
vi.mock('@/components/ui/use-toast', () => ({ useToast: () => ({ toast: vi.fn() }) }))

import { SIEOpeningBalanceReview } from '../SIEOpeningBalanceReview'

const period = { id: 'period-2024', name: '2024', period_start: '2024-01-01', opening_balance_entry_id: null, opening_balance_review_token: 'token',
  opening_balance_review_import_id: 'import-1' } as unknown as FiscalPeriod

afterEach(() => vi.unstubAllGlobals())

/** The lines of text of the opened dialog, for a file whose IB a verifikat books a part of, or none does. */
async function opened(booked_difference: { voucher: string; date: string } | null) {
  vi.stubGlobal('fetch', async () => json(200, { data: { filename: '2024.se', total_debit: 100, total_credit: 100, booked_difference, lines: [
    { account_number: '1930', debit_amount: 100, credit_amount: 0 }, { account_number: '2350', debit_amount: 0, credit_amount: 100 },
  ] } }))
  const page: Page = await renderHook(() => SIEOpeningBalanceReview({ period, canManage: true }), undefined)
  await press(page, 'ib_review_action')
  const lines = drawn(page.current).filter((el) => el.type === 'p').map((el) => textOf(el.props.children))
  await page.unmount()
  return lines
}

it('says that a verifikat already books a part of the file\'s IB, beside the amounts it was taken out of', async () => {
  expect(await opened({ voucher: 'M3', date: '2024-01-01' })).toContain('ib_review_file_difference M3')
  expect((await opened(null)).join()).not.toContain('ib_review_file_difference')
})
