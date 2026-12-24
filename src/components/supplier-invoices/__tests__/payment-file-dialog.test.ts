import { afterEach, expect, it, vi } from 'vitest'
import { drawn, json, type Page } from '@/tests/drawn'
import { renderHook } from '@/tests/render-hook'

vi.mock('next-intl', () => {
  const t = (key: string) => key
  return { useTranslations: () => t, useLocale: () => 'sv' }
})

import PaymentFileDialog from '../PaymentFileDialog'

const LINE = {
  supplier_name: 'Leverantören AB',
  invoice_number: '17',
  warnings: [],
  payee: { label: 'Bankgiro 123-4567' },
  reference: { value: '17' },
  payment_date: '2026-12-28',
  amount: 10000,
}
const amountFields = (page: Page) => drawn(page.current).filter((el) => el.props.inputMode === 'decimal')
const amounts = (page: Page) => amountFields(page).map((el) => el.props.value)

afterEach(() => {
  vi.unstubAllGlobals()
})

it('keeps the amounts typed when the page behind it is drawn again, and reads other invoices anew', async () => {
  const read: string[][] = []
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    const { ids } = JSON.parse(String(init.body)) as { ids: string[] }
    read.push(ids)
    return json(200, { data: { eligible: ids.map((id) => ({ ...LINE, id })), excluded: [], open_credits: [], debtor_ok: true } })
  })
  const dialog = await renderHook(
    (invoiceIds: string[]) => PaymentFileDialog({ open: true, onOpenChange: () => {}, onCreated: () => {}, invoiceIds }),
    ['a', 'b'],
  )
  await dialog.act(() => amountFields(dialog)[0].props.onChange({ target: { value: '5000' } }))
  expect(amounts(dialog)).toEqual(['5000', '10000'])

  await dialog.render(['a', 'b'])
  expect(amounts(dialog)).toEqual(['5000', '10000'])

  await dialog.render(['b'])
  expect(amounts(dialog)).toEqual(['10000'])
  expect(read).toEqual([['a', 'b'], ['b']])
  await dialog.unmount()
})
