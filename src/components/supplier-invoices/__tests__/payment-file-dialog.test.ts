import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { drawn, held, json, press, redLines, type Page } from '@/tests/drawn'
import { renderHook } from '@/tests/render-hook'

vi.mock('next-intl', () => {
  const t = (key: string) => key
  return { useTranslations: () => t, useLocale: () => 'sv' }
})

import PaymentFileDialog from '../PaymentFileDialog'

const LINE = {
  supplier_name: 'Leverantören AB',
  invoice_number: '17',
  warnings: [] as string[],
  payee: { label: 'Bankgiro 123-4567' },
  reference: { value: '17' },
  payment_date: '2026-12-28',
  amount: 10000,
}
const preview = (ids: string[], line: Partial<typeof LINE> = {}) =>
  json(200, { data: { eligible: ids.map((id) => ({ ...LINE, id, ...line })), excluded: [], open_credits: [], debtor_ok: true } })
const field = (page: Page, prop: string, value: string) => drawn(page.current).filter((el) => el.props[prop] === value && el.props.onChange)
const amounts = (page: Page) => field(page, 'inputMode', 'decimal').map((el) => el.props.value)
const fill = (page: Page, prop: string, value: string, typed: string, line = 0) =>
  page.act(() => field(page, prop, value)[line].props.onChange({ target: { value: typed } }))
const create = (page: Page) => press(page, 'create_and_download')
const open = () =>
  renderHook(
    (invoiceIds: string[]) => PaymentFileDialog({ open: true, onOpenChange: () => {}, onCreated: () => {}, invoiceIds }),
    ['a', 'b'],
  )

beforeEach(() => {
  // The watch a red line starts (lost-failure.ts) must not outlive its test.
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('keeps the amounts typed when the page behind it is drawn again, and reads other invoices anew', async () => {
  const read: string[][] = []
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    const { ids } = JSON.parse(String(init.body)) as { ids: string[] }
    read.push(ids)
    return preview(ids)
  })
  const dialog = await open()
  await fill(dialog, 'inputMode', 'decimal', '5000')
  expect(amounts(dialog)).toEqual(['5000', '10000'])

  await dialog.render(['a', 'b'])
  expect(amounts(dialog)).toEqual(['5000', '10000'])

  await dialog.render(['b'])
  expect(amounts(dialog)).toEqual(['10000'])
  expect(read).toEqual([['a', 'b'], ['b']])
  await dialog.unmount()
})

it('the lines of invoices no longer asked about are not drawn when they come last', async () => {
  const { answer, give } = held()
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    const { ids } = JSON.parse(String(init.body)) as { ids: string[] }
    return ids.length === 2 ? answer : preview(ids)
  })
  const dialog = await open()
  await dialog.render(['b'])
  expect(amounts(dialog)).toEqual(['10000'])
  await dialog.act(() => give(preview(['a', 'b'])))
  expect(amounts(dialog)).toEqual(['10000'])
  await dialog.unmount()
})

describe('when the file is asked for', () => {
  const refused = async () => json(409, { error: { code: 'SI_BATCH_DUPLICATE_INVOICE' } })
  /** The server's answers to the request for a file, in order; `now` is what the lines are after the first. */
  function answers(now: Partial<typeof LINE>, ...given: Array<() => Promise<Response>>) {
    const asked: unknown[] = []
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body))
      if (url.endsWith('/preview')) return preview(body.ids, asked.length > 0 ? now : {})
      asked.push(body)
      return given[asked.length - 1]()
    })
    return asked
  }

  it('a refusal reads the lines again under what was typed: the file made past it pays that, on that day', async () => {
    const asked = answers({ warnings: ['already_batched'] }, refused, refused)
    const dialog = await open()
    await fill(dialog, 'inputMode', 'decimal', '4000')
    await fill(dialog, 'type', 'date', '2027-01-07')
    await create(dialog)
    expect(redLines(dialog)).toEqual([expect.stringContaining('create_failed_title: ')])
    expect(amounts(dialog)).toEqual(['4000', '10000'])

    await dialog.act(() => drawn(dialog.current).find((el) => el.props.onCheckedChange)!.props.onCheckedChange(true))
    await create(dialog)
    expect(asked[0]).toEqual({
      items: [
        { supplier_invoice_id: 'a', amount: 4000, payment_date: '2027-01-07' },
        { supplier_invoice_id: 'b', amount: 10000, payment_date: '2026-12-28' },
      ],
    })
    expect(asked[1]).toEqual({ ...(asked[0] as object), confirm_already_batched: true })
    await dialog.unmount()
  })

  it('a typed amount gives way to what is left to pay when that is less', async () => {
    answers({ amount: 3000 }, refused)
    const dialog = await open()
    await fill(dialog, 'inputMode', 'decimal', '4000')
    await fill(dialog, 'inputMode', 'decimal', '2000', 1)
    await create(dialog)
    expect(amounts(dialog)).toEqual(['3000', '2000'])
    await dialog.unmount()
  })

  it('the lines stand still until it has its answer, and no answer is said, with where to look', async () => {
    const { answer, give } = held()
    answers({}, () => answer)
    const dialog = await open()
    const locked = () => [...field(dialog, 'inputMode', 'decimal'), ...field(dialog, 'type', 'date')].map((el) => el.props.disabled)
    await create(dialog)
    expect(locked()).toEqual([true, true, true, true])
    await dialog.act(() => give(new Response('<html>Bad gateway</html>', { status: 502 })))
    expect(locked()).toEqual([false, false, false, false])
    expect(redLines(dialog)).toEqual(['create_no_answer'])
    await dialog.unmount()
  })
})
