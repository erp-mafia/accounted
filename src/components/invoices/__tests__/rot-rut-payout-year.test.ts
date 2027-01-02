/**
 * The payment year "Begär utbetalning" opens on. A begäran must reach
 * Skatteverket by 31 January the year after the buyer paid (lag 2009:194 8 §),
 * or the payout is lost, and a file holds one payment year: in January last
 * year's invoices come before those of the year that has begun.
 */
import { afterEach, expect, it, vi } from 'vitest'
import { control, drawn, json } from '@/tests/drawn'
import { renderHook } from '@/tests/render-hook'

vi.mock('next-intl', () => {
  // The key stands for its text: the tests read by it.
  const t = (key: string) => key
  return { useTranslations: () => t, useLocale: () => 'sv' }
})
vi.mock('@/components/ui/use-toast', () => ({ useToast: () => ({ toast: () => {} }) }))

import RotRutPayoutDialog from '../RotRutPayoutDialog'

const paidOn = (day: string) => ({
  invoice_id: day, invoice_number: day, customer_name: 'Kund', personnummer_last4: '1234',
  betalnings_datum: day, pris_for_arbete: 10000, begart_belopp: 3000,
})

/** Opens the dialog on `today` over invoices paid on `days`: the year it stands on, and the invoices it lists. */
async function opened(today: string, days: string[], focusInvoiceId: string | null = null) {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(`${today}T12:00:00+01:00`) })
  vi.stubGlobal('fetch', async () => json(200, { data: { eligible: days.map(paidOn), blocked: [] } }))
  const page = await renderHook(
    () => RotRutPayoutDialog({ open: true, onOpenChange: () => {}, canWrite: true, focusInvoiceId }),
    undefined,
  )
  await page.act(async () => {})
  const year = control(page, 'rot_rut_year_aria', 0, 'onChange').props.value
  const listed = drawn(page.current).flatMap(({ props }) => (props.htmlFor ? [props.htmlFor.replace('rot-rut-', '')] : []))
  await page.unmount()
  return { year, listed }
}

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it.each([
  ['in January, on the year whose payouts are about to be lost', '2027-01-11', ['2026-12-18', '2027-01-08'], '2026'],
  // 31 January 2027 is a Sunday: the last day is Monday 1 February.
  ['on the last day, on the same year', '2027-02-01', ['2026-12-18', '2027-01-08'], '2026'],
  ['the day after, on the year that can still be requested', '2027-02-02', ['2026-12-18', '2027-01-08'], '2027'],
  ['with only a year that has run out, on that year', '2027-02-02', ['2026-12-18'], '2026'],
])('opens %s', async (_when, today, days, year) => {
  expect(await opened(today, days)).toEqual({ year, listed: days.filter((day) => day.startsWith(year)) })
})

it('opens on the payment year of the invoice it was opened from', async () => {
  expect(await opened('2027-01-11', ['2026-12-18', '2027-01-08'], '2027-01-08')).toEqual({ year: '2027', listed: ['2027-01-08'] })
})
