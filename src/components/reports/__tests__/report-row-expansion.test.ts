import { afterEach, expect, it, vi } from 'vitest'
import type { ReactElement } from 'react'
import { renderHook } from '@/tests/render-hook'
import type { ReportSourceFetcher, ReportSourceLine } from '@/lib/reports/source-lines'

vi.mock('next-intl', () => ({ useTranslations: () => (key: string) => key }))

import { useReportRowExpansion } from '../ReportRowExpansion'

const answer = (description: string) => ({
  lines: [{ journal_entry_id: description, voucher_number: 1, voucher_series: 'A', date: '2026-01-31', description, debit: 100, credit: 0 }] satisfies ReportSourceLine[],
})
const fetching = (description: string) => vi.fn<ReportSourceFetcher>(async () => answer(description))

/** A report row on the page: its period decides its fetcher, and the row stays mounted when the period changes. */
async function row(fetcher: ReportSourceFetcher) {
  const page = await renderHook((f: ReportSourceFetcher) => useReportRowExpansion(f, 'vat-05'), fetcher)
  return {
    period: page.render,
    act: page.act,
    toggle: () => page.act(() => (page.current.toggle as ReactElement<{ onToggle: () => void }>).props.onToggle()),
    /** The vouchers the open row lists; null while they load, undefined when it is closed. */
    vouchers: () => {
      const panel = page.current.panel(2) as ReactElement<{ lines: ReportSourceLine[] | null }> | null
      return panel?.props.lines?.map((line) => line.description) ?? (panel ? null : undefined)
    },
  }
}

afterEach(() => vi.unstubAllGlobals())

it('an open row lists the new period\'s vouchers when the period changes', async () => {
  const { period, toggle, vouchers } = await row(fetching('january'))
  await toggle()
  expect(vouchers()).toEqual(['january'])
  await period(fetching('february'))
  expect(vouchers()).toEqual(['february'])
})

it('an open row lists nothing from the earlier period while the new one loads', async () => {
  const { period, toggle, vouchers } = await row(fetching('january'))
  await toggle()
  await period(() => new Promise(() => {}))
  expect(vouchers()).toBeNull()
})

it('a late answer for the earlier period does not replace the new one', async () => {
  let giveJanuary!: (value: ReturnType<typeof answer>) => void
  const { period, toggle, vouchers, act } = await row(() => new Promise((resolve) => (giveJanuary = resolve)))
  await toggle()
  await period(fetching('february'))
  await act(() => giveJanuary(answer('january')))
  expect(vouchers()).toEqual(['february'])
})

it('a closed row asks for nothing when the period changes, and for the new period when it opens', async () => {
  const january = fetching('january')
  const february = fetching('february')
  const { period, toggle, vouchers } = await row(january)
  await period(february)
  expect(january).not.toHaveBeenCalled()
  expect(february).not.toHaveBeenCalled()
  await toggle()
  expect(vouchers()).toEqual(['february'])
})

it('closing and opening a row again keeps what it read', async () => {
  const january = fetching('january')
  const { toggle, vouchers } = await row(january)
  await toggle()
  await toggle()
  expect(vouchers()).toBeUndefined()
  await toggle()
  expect(vouchers()).toEqual(['january'])
  expect(january).toHaveBeenCalledTimes(1)
})
