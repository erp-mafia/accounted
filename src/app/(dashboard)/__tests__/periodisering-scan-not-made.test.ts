/**
 * Step 3 of the year-end periodisering page lists the invoices that run into
 * the next year. When they could not be looked through it says so, with a
 * button that looks again: "none were found" is for a scan that was made.
 */
import { afterEach, expect, it, vi } from 'vitest'
import { LoadError } from '@/components/ui/empty-state'
import { drawn, json, textOf, type Page } from '@/tests/drawn'
import { renderHook } from '@/tests/render-hook'

vi.mock('next-intl', () => {
  const t = (key: string) => key
  return { useTranslations: () => t, useLocale: () => 'sv' }
})
vi.mock('next/navigation', () => {
  const params = new URLSearchParams('period=period-1')
  return { useSearchParams: () => params }
})
vi.mock('@/lib/hooks/use-can-write', () => ({ useCanWrite: () => ({ canWrite: true }) }))
vi.mock('@/components/ui/use-toast', () => ({ useToast: () => ({ toast: () => {} }) }))
vi.mock('@/contexts/CompanyContext', () => ({ useCompany: () => ({ company: { id: 'company-1', entity_type: 'aktiebolag' } }) }))
vi.mock('@/lib/reference-data/hooks', () => {
  const periods = [
    { id: 'period-1', name: '2025', period_start: '2025-01-01', period_end: '2025-12-31', is_closed: false, closing_entry_id: null },
  ]
  return { useFiscalPeriods: () => ({ periods, isLoading: false, error: null, refresh: () => {} }) }
})

import PeriodiseringWizardPage from '../bookkeeping/year-end/periodisering/page'

afterEach(() => vi.unstubAllGlobals())

const found = {
  source_invoice_id: 'invoice-1',
  source_type: 'supplier_invoice',
  original_amount: 12_000,
  periodisering_amount: 6_000,
  parsed_start: '2025-07-01',
  parsed_end: '2026-06-30',
  confidence: 'high',
  reason: 'Perioden löper in i nästa år',
  source_label: 'Försäkring',
  suggested_prepaid_account: '1710',
  suggested_deferred_account: null,
}

/** The page at step 3, where the server has looked through the invoices and answers with `scans` in turn. */
async function openStep3(...scans: Array<Array<typeof found> | null>) {
  vi.stubGlobal('fetch', async () =>
    json(200, {
      data: {
        fiscalPeriod: { id: 'period-1', name: '2025', period_start: '2025-01-01', period_end: '2025-12-31' },
        proposals: [],
        notices: [],
        autoDetected: scans.shift(),
      },
    }),
  )
  const page: Page = await renderHook(() => PeriodiseringWizardPage(), undefined)
  const step = () => drawn(page.current).find((el) => el.props.onNext)!
  await page.act(() => step().props.onNext())
  await page.act(() => step().props.onNext())
  /** What the step itself draws. */
  const shown = () => drawn((step().type as (props: unknown) => unknown)(step().props))
  return {
    page,
    says: (text: string) => shown().some((el) => textOf(el) === text),
    failure: () => shown().find((el) => el.type === LoadError),
  }
}

it('says that the invoices could not be looked through, and finds them on the button', async () => {
  const step = await openStep3(null, [found])
  expect([step.says('auto_none'), step.failure()?.props.title]).toEqual([false, 'load_failed'])

  await step.page.act(() => step.failure()!.props.onRetry())
  expect([step.failure(), step.says('Försäkring')]).toEqual([undefined, true])
  await step.page.unmount()
})

it('says that none were found when the invoices were looked through', async () => {
  const step = await openStep3([])
  expect([step.says('auto_none'), step.failure()]).toEqual([true, undefined])
  await step.page.unmount()
})
