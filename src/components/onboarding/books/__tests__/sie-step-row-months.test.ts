/**
 * The onboarding's SIE step with a file whose rows are dated in another month
 * than their verifikat. It books with its own fixed options and has no review
 * step, so it says itself where those rows go, and offers the same choice
 * under Ändra: off until switched on, and sent for every file.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { control, drawn, press, type Page } from '@/tests/drawn'
import { renderHook } from '@/tests/render-hook'
import type { SIEVoucherMonths } from '@/lib/import/types'

vi.mock('@/components/settings/useSettings', () => ({ useCompanySettings: () => ({ settings: null }) }))
vi.mock('@/lib/reference-data/invalidate', () => ({ invalidateReferenceData: async () => {} }))
vi.mock('@/lib/import/sie-job-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/import/sie-job-client')>()),
  uploadSIEFile: async (file: File) => `stored/${file.name}`,
  waitForSIEJob: async () => ({ success: true, journalEntriesCreated: 3 }),
}))
// A key stands for its text, with the number in it; sie-review-row-months.test.ts reads the texts themselves.
vi.mock('next-intl', () => {
  const byKey = Object.assign((key: string, values?: { count?: number }) => (values?.count === undefined ? key : `${key}:${values.count}`), { rich: (key: string) => key })
  return { useTranslations: () => byKey, useLocale: () => 'sv' }
})

import type { BooksCtx } from '../context'
import { SieStep } from '../steps/SieStep'
import { Sentence, Switch } from '../ui/Sentence'
import { Theater } from '../ui/Theater'
import { Facts } from '../ui/Verdicts'

const months = (counts: Partial<SIEVoucherMonths> = {}): SIEVoucherMonths => ({
  vouchers: 2, movable: 2, split: 1, added: 1, kept: 0, outside: 0, keptVouchers: [], examples: [], ...counts,
})

let page: Page
let sent: Record<string, unknown>[]
beforeEach(() => { sent = [] })
afterEach(async () => {
  await page?.unmount()
  vi.unstubAllGlobals()
})

/** The step with these files dropped on it, one per year, ten verifikat in each. */
async function drop(...files: (SIEVoucherMonths | undefined)[]) {
  vi.stubGlobal('fetch', async (url: string, { body }: { body: FormData }) => {
    if (url.endsWith('/execute')) {
      sent.push(JSON.parse(body.get('options') as string))
      return new Response(JSON.stringify({ data: { importId: 'import-1' } }), { status: 202 })
    }
    const year = 2025 + Number(String(body.get('filename')).slice(0, 1))
    return new Response(JSON.stringify({
      parsed: {
        header: { companyName: 'Exempel AB', fiscalYears: [{ start: `${year}-01-01` }] }, accounts: [],
        stats: { totalAccounts: 4, totalVouchers: 10, fiscalYearStart: `${year}-01-01`, fiscalYearEnd: `${year}-12-31` },
      },
      mappings: [], preview: { openingBalanceTotal: 0, voucherMonths: files[year - 2025] },
    }))
  })
  const ctx = { state: { provider: null }, dispatch: () => {}, flags: {}, findings: null, loadFindings: async () => null, isLeaving: () => false }
  page = await renderHook(SieStep, { ctx: ctx as unknown as BooksCtx })
  // The show's pauses take no time here.
  Object.assign(window, { setTimeout: (fn: () => void) => { fn(); return 0 }, clearTimeout: () => {} })
  const input = drawn(page.current).find((el) => el.props.type === 'file')!
  await page.act(() => input.props.onChange({ target: { files: files.map((_, n) => new File(['#FLAGGA 0'], `${n}.se`)), value: '' } }))
  await until(() => control(page, `sie_import:${files.length}`))
}
/** The step does its reading and importing on its own time. */
const until = (check: () => void) => vi.waitFor(async () => { await page.act(() => {}); check() }, { timeout: 30_000 })
/** Ändra, under the sentence that says what will be imported. */
const change = () => page.act(() => drawn(page.current).find((el) => el.type === Sentence)!.props.onToggle())
const told = (): string[] => drawn(page.current).filter((el) => el.type === Facts).flatMap((el) => el.props.facts.map((fact: { text: string }) => fact.text))
const choice = () => drawn(page.current).find((el) => el.type === Switch && el.props.label === 'rows_by_month')
const progress = () => drawn(page.current).find((el) => el.type === Theater)?.props.progress
async function importAll(files: number) {
  await press(page, `sie_import:${files}`)
  await until(() => expect(progress().phase).toBe('complete'))
  expect(sent).toHaveLength(files)
}

describe('rows dated in another month than their verifikat', { timeout: 60_000 }, () => {
  it('are said to be booked on the verifikat\'s date, and are, unless something else is chosen', async () => {
    await drop(months())
    expect(told()).toContain('rows_by_month_off:2')
    await change()
    expect(choice()!.props.on).toBe(false)
    await importAll(1)
    expect(sent[0]).not.toHaveProperty('splitVouchersByMonth')
    expect(progress().total).toBe(10)
  })

  it('are booked in their own month when chosen: said, sent for every file and counted', async () => {
    await drop(months(), months({ kept: 1 }))
    await change()
    await page.act(() => choice()!.props.onToggle())
    expect(choice()!.props.on).toBe(true)
    expect(told()).toContain('rows_by_month_split:2 rows_by_month_whole:2 rows_by_month_kept:1')
    await importAll(2)
    expect(sent.map((options) => options.splitVouchersByMonth)).toEqual([true, true])
    expect(progress().total).toBe(22)
  })

  it('are asked about anew for another file', async () => {
    await drop(months(), months())
    await change()
    await page.act(() => choice()!.props.onToggle())
    await press(page, 'sie_other_file')
    const input = drawn(page.current).find((el) => el.props.type === 'file')!
    await page.act(() => input.props.onChange({ target: { files: [new File(['#FLAGGA 0'], '1.se')], value: '' } }))
    await until(() => control(page, 'sie_import:1'))
    expect(told()).toContain('rows_by_month_off:2')
    await importAll(1)
    expect(sent[0]).not.toHaveProperty('splitVouchersByMonth')
  })

  it('are said to stop the import of a verifikat that is in the year only by them, until they are', async () => {
    await drop(months({ outside: 1 }), months({ outside: 2 }))
    expect(told()).toEqual(expect.arrayContaining(['rows_by_month_outside:3', 'rows_by_month_off:1']))
    await change()
    await page.act(() => choice()!.props.onToggle())
    expect(told().filter((text) => text.includes('outside') || text.includes('off'))).toEqual([])
  })

  it('are no choice when none can move, and nothing at all in a file without them', async () => {
    await drop(months({ movable: 0, split: 0, added: 0, kept: 2 }))
    expect(told()).toContain('rows_by_month_off:2')
    await change()
    expect(choice()).toBeUndefined()
    await page.unmount()

    await drop(undefined)
    expect(told()).toEqual(['Exempel AB'])
    await change()
    expect(choice()).toBeUndefined()
  })
})
