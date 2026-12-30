/**
 * Moms, Granska: the vouchers under a ruta are those of the amount beside
 * them. The page keeps the earlier declaration on screen while the next period
 * loads, and an open row stays open when the period changes.
 */
import { afterEach, expect, it, vi } from 'vitest'
import type { ReactElement } from 'react'
import { drawn, held, json } from '@/tests/drawn'
import { renderHook } from '@/tests/render-hook'
import type { ReportSourceLine } from '@/lib/reports/source-lines'

vi.mock('next-intl', () => {
  const t = (key: string) => key
  return { useTranslations: () => t, useLocale: () => 'sv' }
})
vi.mock('next/navigation', () => {
  const params = new URLSearchParams()
  return { useSearchParams: () => params }
})
vi.mock('@/lib/reference-data/hooks', () => ({ useFiscalPeriods: () => ({ periods: [], isLoading: false }) }))
vi.mock('@/components/settings/useSettings', () => {
  const settings = { company_id: 'c-1', vat_registered: true, moms_period: 'monthly', entity_type: 'aktiebolag', fiscal_year_start_month: 1 }
  return { useCompanySettings: () => ({ settings, isLoading: false, loadFailed: false, refetch: () => {} }) }
})
vi.mock('@/lib/hooks/use-can-write', () => ({ useCanWrite: () => ({ canWrite: true }) }))
vi.mock('@/components/reports/use-vat-settlement-proposal', () => ({
  useVatSettlementProposal: () => ({ upToDate: true, bookingStatus: null, booked: null, proposal: null, loading: false, error: null }),
}))
vi.mock('@/components/reports/VatMarkEarlierFiledDialog', () => ({
  VatMarkEarlierFiledDialog: () => null,
  useEarlierVatPeriods: () => ({ periods: [] }),
}))

import VatDeclarationView from '../lazy-views/VatDeclarationView'

const RUTOR = ['05', '06', '07', '08', '10', '11', '12', '20', '21', '22', '23', '24', '30', '31', '32', '35', '36', '37', '38', '39', '40', '41', '42', '48', '49', '50', '60', '61', '62']

/** A month's declaration that passes the checks, so the page opens Granska; its sales name its month. */
const declaration = (month: number) => ({
  period: { type: 'monthly', year: 2026, period: month, start: '2026-01-01', end: '2026-01-31' },
  rutor: { ...Object.fromEntries(RUTOR.map((ruta) => [`ruta${ruta}`, 0])), ruta05: month * 400, ruta10: month * 100, ruta49: month * 100 },
  invoiceCount: 1,
  transactionCount: 0,
  breakdown: {
    invoices: { ruta05: month * 400, ruta10: month * 100, ruta11: 0, ruta12: 0, base25: month * 400, base12: 0, base6: 0 },
    transactions: { ruta48: 0 },
    receipts: { ruta48: 0 },
  },
})

afterEach(() => vi.unstubAllGlobals())

it('an open ruta lists the vouchers of the declaration on screen, before and after the next period has loaded', async () => {
  const april = held()
  vi.stubGlobal('fetch', async (url: string) => {
    const { pathname, searchParams } = new URL(url, 'https://app.test')
    const month = Number(searchParams.get('period'))
    if (pathname.endsWith('/sources')) return json(200, { data: { lines: [{ description: `month ${month}` }] } })
    if (pathname !== '/api/reports/vat-declaration') return json(200, { data: [] })
    return month === 4 ? april.answer : json(200, { data: declaration(month) })
  })
  const page = await renderHook(() => VatDeclarationView(), undefined)
  const pick = (month: number) =>
    page.act(() => drawn(page.current).find((el) => el.props.ariaLabel === 'period_aria')!.props.onChange(`2026:${month}`))
  const ruta05 = () => drawn(page.current).find((el) => el.props.ruta === '05')!

  await pick(3)
  await pick(4)
  // April is asked for and has not answered: March's amount is still the one on screen.
  expect(ruta05().props.amount).toBe(1200)
  const VatRutaRow = ruta05().type as (props: unknown) => ReactElement
  const row = await renderHook((props: unknown) => VatRutaRow(props), ruta05().props)
  const vouchers = () =>
    drawn(row.current).flatMap((el) => (el.props.lines as ReportSourceLine[] | undefined) ?? []).map((line) => line.description)
  await row.act(() => drawn(row.current).find((el) => el.props.onToggle)!.props.onToggle())
  expect(vouchers()).toEqual(['month 3'])

  await page.act(() => april.give(json(200, { data: declaration(4) })))
  expect(ruta05().props.amount).toBe(1600)
  await row.render(ruta05().props)
  expect(vouchers()).toEqual(['month 4'])
})
