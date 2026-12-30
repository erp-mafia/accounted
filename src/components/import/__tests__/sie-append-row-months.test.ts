/**
 * A year that is imported already, and a file with new verifikat whose rows
 * are dated in another month than the verifikat: the step that shows what is
 * added asks where those rows are booked. It starts on what the year's last
 * import did, and shows the verifikat as they are booked with the answer.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useState } from 'react'
import { drawn, type Page } from '@/tests/drawn'
import { renderHook } from '@/tests/render-hook'

vi.mock('next-intl', () => {
  const byKey = Object.assign((key: string, values?: { count?: number }) => (values?.count === undefined ? key : `${key}:${values.count}`), { rich: (key: string) => key })
  return { useTranslations: () => byKey, useLocale: () => 'sv' }
})
vi.mock('@/components/import/MigrationRestartOffer', () => ({ MigrationRestartOffer: () => null }))

import type { SIEAppendPlan } from '@/lib/import/sie-append'
import { RowMonthsChoice } from '../RowMonthsChoice'
import { SIEExistingYearChoice } from '../SIEExistingYearChoice'

const MONTHS = { vouchers: 1, movable: 1, split: 1, added: 1, kept: 0, outside: 0, keptVouchers: [], examples: [] }
const row = (sourceOrdinal: number) => ({ sourceOrdinal, sourceId: `T${sourceOrdinal}`, date: '2026-08-31', description: 'Hyra', amount: 7,
  verdict: 'new' as const, series: 'T', matchedVoucher: null, yearEnd: false })
const plan = (fields: Partial<SIEAppendPlan> = {}): SIEAppendPlan => ({
  fiscalPeriodId: 'p', baseImportId: 'b', fiscalYear: null, counts: { total: 3, present: 1, conflicts: 0, possibleDuplicates: 0, new: 2, toAdd: 2 },
  vouchers: [row(1)], vouchersTruncated: false, voucherRows: 1, series: [], yearSeries: [], warnings: [], refusal: null, ...fields })

let page: Page
let asked: Record<string, unknown>[]
/** What the page is told of the plan: null while it is read, and the import waits. */
let told: ('waiting' | 'by month' | 'on its date')[]
let answer: (options: Record<string, unknown>) => SIEAppendPlan
beforeEach(() => {
  asked = []
  told = []
  vi.stubGlobal('fetch', async (_url: string, { body }: { body: FormData }) => {
    asked.push(JSON.parse(body.get('options') as string))
    return new Response(JSON.stringify({ data: answer(asked.at(-1)!) }))
  })
})
afterEach(async () => {
  await page?.unmount()
  vi.unstubAllGlobals()
})

const mappings: never[] = []
const seriesMap = {}
/** The step with the page's answer beside it. */
function Step() {
  const [rowsByMonth, setRowsByMonth] = useState<boolean | null>(null)
  return SIEExistingYearChoice({ mode: 'append', onModeChange: () => {}, appendOnly: false, storagePath: 'stored/f.se', filename: 'f.se', mappings,
    includePossibleDuplicates: false, onIncludePossibleDuplicatesChange: () => {}, seriesMap, onSeriesMapChange: () => {},
    rowsByMonth, onRowsByMonthChange: setRowsByMonth,
    onPlan: (read) => { told.push(!read ? 'waiting' : read.voucherMonths?.byMonth ? 'by month' : 'on its date') } })
}
const choice = () => drawn(page.current).find((el) => el.type === RowMonthsChoice)?.props
const until = (check: () => void) => vi.waitFor(async () => { await page.act(() => {}); check() })

describe('rows dated in another month, in verifikat added to an imported year', () => {
  it.each([true, false])('start on what the year\'s last import did (%s), and are planned again with the answer', async (byMonth) => {
    answer = ({ splitVouchersByMonth }) => plan({ voucherMonths: { ...MONTHS, byMonth: (splitVouchersByMonth as boolean | undefined) ?? byMonth } })
    page = await renderHook(Step, {})
    await until(() => expect(choice()).toMatchObject({ byMonth, appending: true, months: MONTHS }))
    expect(asked).toEqual([{ includePossibleDuplicates: false, seriesMap: {} }])

    await page.act(() => choice()!.onChange(!byMonth))
    expect(choice()!.byMonth).toBe(!byMonth)
    await until(() => expect(asked).toHaveLength(2))
    expect(asked[1]).toEqual({ includePossibleDuplicates: false, seriesMap: {}, splitVouchersByMonth: !byMonth })
  })

  it('are not imported by the plan of the earlier answer while the new one is read', async () => {
    answer = ({ splitVouchersByMonth }) => plan({ voucherMonths: { ...MONTHS, byMonth: splitVouchersByMonth !== false } })
    page = await renderHook(Step, {})
    await until(() => expect(told).toEqual(['waiting', 'by month']))
    await page.act(() => choice()!.onChange(false))
    await until(() => expect(told).toEqual(['waiting', 'by month', 'waiting', 'on its date']))
  })

  it('are not mentioned when no added verifikat has such a row', async () => {
    answer = () => plan()
    page = await renderHook(Step, {})
    await until(() => expect(drawn(page.current).map((el) => el.props.children)).toContain('T1'))
    expect(choice()).toBeUndefined()
  })

  it('leave the refusal to the plan, which names the verifikat', () => {
    const outside = { months: { ...MONTHS, outside: 1 }, byMonth: false, onChange: () => {} }
    const said = (props: object) => drawn(RowMonthsChoice({ ...outside, ...props })).map((el) => el.props.children)
    expect(said({})).toContain('rows_by_month_outside:1')
    expect(said({ appending: true })).not.toContain('rows_by_month_outside:1')
  })

  it('make more rows than verifikat in the file, and the rest is counted by rows', async () => {
    answer = () => plan({ vouchers: Array.from({ length: 101 }, (_, i) => row(i)), voucherRows: 140 })
    page = await renderHook(Step, {})
    await until(() => expect(drawn(page.current).map((el) => el.props.children)).toContain('more_rows:40'))
  })
})
