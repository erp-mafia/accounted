/**
 * The SIE wizard around the question about the opening balance's difference
 * (sie-opening-difference.ts): when the comparison with the books is this
 * import's own, when it has to be read again, which import the approved rows
 * go with, how long accounts that are acknowledged stay so, and the year the
 * guide Ingående balanser opens on when the file's is to be booked there.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ComponentProps } from 'react'
import { control, drawn, held, json, redLines, textOf, type Drawn, type Page } from '@/tests/drawn'
import { renderHook } from '@/tests/render-hook'
import type { AccountMapping, ImportPreview, OpeningBalanceContinuity } from '@/lib/import/types'

vi.mock('next-intl', () => {
  // The key stands for its text.
  const t = Object.assign((key: string) => key, { rich: (key: string) => key })
  return { useTranslations: () => t, useLocale: () => 'sv' }
})
const address = vi.hoisted(() => ({ params: new URLSearchParams('mode=sie'), replace: vi.fn() }))
vi.mock('next/navigation', () => {
  const router = { push: () => {}, replace: address.replace }
  return { useRouter: () => router, useSearchParams: () => address.params, usePathname: () => '/import' }
})
vi.mock('@/contexts/CompanyContext', () => {
  const context = { company: { id: 'company-1', entity_type: 'aktiebolag' }, isSandbox: false, role: 'owner' }
  return { useCompany: () => context, useCompanyOptional: () => context, useCapability: () => true }
})
vi.mock('@/lib/hooks/use-can-write', () => ({ useCanWrite: () => ({ canWrite: true }) }))
vi.mock('@/lib/hooks/use-unsaved-changes', () => ({ useUnsavedChanges: () => {} }))
vi.mock('@/components/ui/use-toast', () => ({ useToast: () => ({ toast: () => {} }) }))
vi.mock('@/lib/reference-data/hooks', () => {
  const settings = { settings: { vat_registered: false } }
  const cash = { cashAccounts: [], isLoading: false }
  const years = { isLoading: false, periods: [2027, 2026].map((year) => ({
    id: `year-${year}`, name: String(year), period_start: `${year}-01-01`, period_end: `${year}-12-31`, is_closed: false, locked_at: null, opening_balances_set: false,
  })) }
  return { useCompanySettings: () => settings, useCashAccounts: () => cash, useFiscalPeriods: () => years }
})
vi.mock('@/lib/reference-data/fetchers', () => ({ fetchAccounts: async () => [] }))
vi.mock('@/lib/reference-data/invalidate', () => ({ invalidateReferenceData: async () => {} }))
vi.mock('@/components/bank-feed/use-open-payments-availability', () => ({ useOpenPaymentsAvailability: () => ({ status: 'unavailable' }) }))
vi.mock('@/lib/supabase/client', () => {
  const none = Promise.resolve({ data: [], error: null })
  const query: object = new Proxy({}, { get: (_, key) => (key === 'then' ? none.then.bind(none) : () => query) })
  return { createClient: () => ({ from: () => query }) }
})
vi.mock('@/lib/import/sie-job-client', () => ({ uploadSIEFile: async (file: File) => `c1/${file.name}` }))

import OpeningBalancePeriodStep from '@/components/import/OpeningBalancePeriodStep'
import { openingBalancesHref } from '@/lib/import/register-import-link'
import ImportPage from '../import/page'

const ROWS = [{ account: '2350', difference: -400 }, { account: '2390', difference: 400 }]
const continuity = (overrides: Partial<OpeningBalanceContinuity> = {}): OpeningBalanceContinuity => ({
  carriedForward: true, booking: 'offered', sourceEdits: [], missingYears: [], noVouchers: false,
  differences: [{ account: '2350', file: -600, books: -1000, difference: -400 }, { account: '2390', file: -400, books: 0, difference: 400 }],
  ...overrides,
})
const mapping = (account: string): AccountMapping =>
  ({ sourceAccount: account, sourceName: account, targetAccount: account, targetName: account, confidence: 1, matchType: 'exact', isOverride: false })
/** A target to look over: the mapping step is on the way to the review. */
const UNSURE = [mapping('1930'), mapping('2350'), { ...mapping('2390'), confidence: 0.1 }]
const file = (year: number, compared: OpeningBalanceContinuity) => ({
  preview: {
    companyName: 'Exempel AB', orgNumber: null, fiscalYearStart: `${year}-01-01`, fiscalYearEnd: `${year}-12-31`,
    accountCount: 3, voucherCount: 1, transactionLineCount: 2, openingBalanceTotal: 1000,
    trialBalance: { totalDebit: 1000, totalCredit: 1000, isBalanced: true },
    mappingStatus: { total: 3, mapped: 3, unmapped: 0, lowConfidence: 0 },
    excludedSystemAccounts: [], issues: [], openingBalanceContinuity: compared,
  } satisfies ImportPreview,
  mappings: ['1930', '2350', '2390'].map(mapping),
  parsed: { issues: [] as [] },
  existingImport: null as { id: string } | null,
})
const OPTIONS = { createFiscalPeriod: true, importOpeningBalances: true, importTransactions: true, updateAccountNames: true,
  voucherSeries: 'B', openingBalanceSeries: 'M', markImportedNoDocRequired: false }

interface Sent { url: string; form: FormData }
let sent: Sent[] = []
let parsed: (form: FormData) => Response | Promise<Response>
const optionsOf = ({ form }: Sent) => JSON.parse(String(form.get('options'))) as Record<string, unknown>
const executed = () => sent.filter((request) => request.url === '/api/import/sie/execute')
const rereads = () => sent.filter((request) => request.url === '/api/import/sie/parse' && request.form.has('mappings'))

/** What an element draws, run as the page runs it. */
const run = (el: Drawn, more: object = {}): Promise<Page> =>
  renderHook((props: object) => (el.type as (props: object) => unknown)(props), { ...el.props, ...more })

async function openWizard(more: object = {}) {
  const landing = await renderHook(() => ImportPage(), undefined)
  const wizard = drawn(landing.current).find((el) => 'onOpenManualOpeningBalances' in el.props)!
  await landing.unmount()
  const page = await run(wizard, more)
  /** The step on screen, by a prop only it takes. */
  const step = (prop: string) => drawn(page.current).find((el) => prop in el.props)!.props
  const settle = () => page.act(() => new Promise<void>((done) => setTimeout(done, 0)))
  const pick = async (...names: string[]) => {
    const files = names.map((name) => new File(['#FLAGGA 0'], name))
    await page.act(() => (files.length > 1 ? step('onFilesSelect').onFilesSelect(files) : step('onFileSelect').onFileSelect(files[0])))
    await settle()
  }
  const goOn = () => page.act(() => step('onContinue').onContinue())
  const remap = (account: string, target: string) => page.act(() => step('onMappingChange').onMappingChange(account, target, target))
  const back = () => page.act(() => step('onExecute').onBack())
  const execute = (options: object) => page.act(() => step('onExecute').onExecute({ ...OPTIONS, ...options }))
  const said = (key: string) => drawn(page.current).some((el) => el.type === 'p' && textOf(el) === key)
  return { page, step, settle, pick, goOn, remap, back, execute, said, onScreen: (prop: string) => drawn(page.current).some((el) => prop in el.props) }
}

beforeEach(() => {
  sent = []
  parsed = () => json(200, file(2026, continuity()))
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const request = { url, form: init.body as FormData }
    sent.push(request)
    return url === '/api/import/sie/parse' ? parsed(request.form) : json(200, { data: { importId: `job-${executed().length}` } })
  })
})
afterEach(() => {
  address.params = new URLSearchParams('mode=sie')
  address.replace.mockClear()
  vi.unstubAllGlobals()
})

describe('the guide Ingående balanser', () => {
  /** The year its last step has picked, with a row typed on the way there. */
  async function yearPicked(landing: Page): Promise<string> {
    const inside = (page: Page, prop: string) => drawn(page.current).find((el) => prop in el.props)!
    const wizard = await run(inside(landing, 'onResumeSieImport'))
    const guide = await run(inside(wizard, 'entityPicker'))
    await guide.act(() => inside(guide, 'onStartWithoutFile').props.onStartWithoutFile())
    await guide.act(() => inside(guide, 'onContinue').props.onContinue([{ id: 'a', account_number: '1930', account_name: '', debit_amount: 0, credit_amount: 0 }]))
    // The page loads the step when it is reached.
    const lastStep: Page = await renderHook(OpeningBalancePeriodStep, inside(guide, 'onExecute').props as ComponentProps<typeof OpeningBalancePeriodStep>)
    const picked = inside(lastStep, 'onValueChange').props.value
    for (const page of [lastStep, guide, wizard]) await page.unmount()
    return picked
  }
  const open = () => renderHook(() => ImportPage(), undefined) as Promise<Page>

  it('opens on the year of the file it was opened from, until the person goes back to the choices', async () => {
    const landing = await open()
    const at = (prop: string) => drawn(landing.current).find((el) => prop in el.props)!.props
    await landing.act(() => at('onOpenManualOpeningBalances').onOpenManualOpeningBalances(new File([''], '2026.se'), '2026-01-01'))
    expect(await yearPicked(landing)).toBe('year-2026')
    await landing.act(() => at('onResumeSieImport').onBack())
    await landing.act(() => control(landing, 'csv_data_title').props.onClick())
    expect(await yearPicked(landing)).toBe('year-2027')
    await landing.unmount()
  })

  it.each([
    [openingBalancesHref('2026-01-01'), 'year-2026'],
    ['/import?mode=csv_data', 'year-2027'],
  ])('opens on the year of a link, and leaves none of it in the address: %s', async (link, year) => {
    address.params = new URL(link, 'https://example.test').searchParams
    const landing = await open()
    expect(await yearPicked(landing)).toBe(year)
    await landing.act(() => drawn(landing.current).find((el) => 'onResumeSieImport' in el.props)!.props.onBack())
    expect(address.replace.mock.calls.map(([to]) => to)).toEqual(['/import'])
    await landing.unmount()
  })

  it('is handed the file and its year by the preview, and is no way out of several files at once', async () => {
    const opened = vi.fn()
    const one = await openWizard({ onOpenManualOpeningBalances: opened })
    await one.pick('2026.se')
    await one.page.act(() => one.step('onCreateAccounts').onOpenManualOpeningBalances())
    expect(opened.mock.calls).toEqual([[expect.objectContaining({ name: '2026.se' }), '2026-01-01']])
    await one.page.unmount()
    parsed = (form) => json(200, file(form.get('filename') === '2025.se' ? 2025 : 2026, continuity()))
    const several = await openWizard({ onOpenManualOpeningBalances: opened })
    await several.pick('2026.se', '2025.se')
    expect(several.step('onCreateAccounts').onOpenManualOpeningBalances).toBeUndefined()
    await several.page.unmount()
  })
})

describe('one file', () => {
  it('asks in the review, and the import takes exactly the rows approved there', async () => {
    const { page, step, pick, goOn, execute } = await openWizard()
    await pick('2026.se')
    expect(step('onCreateAccounts').comparisonHolds).toBe(true)
    await goOn()
    expect(step('onExecute')).toMatchObject({ comparisonHolds: true, blocked: false })
    await execute({ bookOpeningBalanceDifference: ROWS })
    expect(optionsOf(executed()[0])).toMatchObject({ bookOpeningBalanceDifference: ROWS, onExistingPeriod: 'block' })
    // The mapping is the one the preview was measured through.
    expect(rereads()).toEqual([])
    await page.unmount()
  })

  it('books nothing without them', async () => {
    const { page, pick, goOn, execute } = await openWizard()
    await pick('2026.se')
    await goOn()
    await execute({})
    expect(optionsOf(executed()[0])).not.toHaveProperty('bookOpeningBalanceDifference')
    await page.unmount()
  })

  it('has no comparison of its own when it is added to the year\'s import, and has one when it replaces it', async () => {
    parsed = () => json(200, { ...file(2026, continuity()), existingImport: { id: 'earlier' } })
    const { page, step, pick, goOn } = await openWizard()
    await pick('2026.se')
    expect(step('onCreateAccounts').comparisonHolds).toBe(false)
    await goOn()
    expect(step('onExecute')).toMatchObject({ comparisonHolds: false, blocked: true })
    await page.act(() => step('onModeChange').onPlan({ refusal: { reason: 'opening_balance' } }))
    expect(step('onExecute').blocked).toBe(true)
    await page.act(() => step('onModeChange').onPlan({ refusal: null }))
    expect(step('onExecute')).toMatchObject({ comparisonHolds: false, blocked: false })
    await page.act(() => step('onModeChange').onModeChange('replace'))
    expect(step('onExecute')).toMatchObject({ comparisonHolds: true, blocked: false })
    await page.unmount()
  })
})

describe('an account mapped to another target after the preview', () => {
  /** To the review with 2390 going to 2399: the row the preview showed on 2390 is on 2399 now. */
  async function remapped(answer: Promise<Response>) {
    const missingYears = [{ from: '2027-01-01', to: '2027-12-31' }]
    parsed = (form) => (form.has('mappings') ? answer : json(200, {
      ...file(2026, continuity({ missingYears })), mappings: UNSURE,
    }))
    const wizard = await openWizard()
    await wizard.pick('2026.se')
    await wizard.goOn()
    await wizard.remap('2390', '2399')
    expect(rereads()).toEqual([])
    await wizard.goOn()
    return { ...wizard, missingYears }
  }
  const moved = continuity({
    differences: [{ account: '2350', file: -600, books: -1000, difference: -400 }, { account: '2399', file: -400, books: 0, difference: 400 }],
  })

  it('has the comparison read again before the import can start', async () => {
    const answer = held()
    const { page, step, settle, said, missingYears } = await remapped(answer.answer)
    expect(step('onExecute')).toMatchObject({ comparisonHolds: false, blocked: true })
    expect(said('ib_difference_rereading')).toBe(true)
    expect(rereads()).toHaveLength(1)
    const [{ form }] = rereads()
    expect(form.get('storagePath')).toBe('c1/2026.se')
    expect(JSON.parse(String(form.get('mappings'))).map((m: AccountMapping) => m.targetAccount)).toEqual(['1930', '2350', '2399'])

    answer.give(json(200, file(2026, moved)))
    await settle()
    expect(step('onExecute')).toMatchObject({ comparisonHolds: true, blocked: false })
    expect(said('ib_difference_rereading')).toBe(false)
    // The rows are the new ones; the years missing around the file are the ones first shown.
    expect(step('onExecute').preview.openingBalanceContinuity).toEqual({ ...moved, missingYears })
    expect(rereads()).toHaveLength(1)
    await page.unmount()
  })

  it('holds the import and says so when it could not be read, and reads it again from the step before', async () => {
    const { page, step, settle, back, goOn, onScreen } = await remapped(Promise.resolve(json(500, { error: { message: 'Filen kunde inte läsas.' } })))
    await settle()
    expect(step('onExecute').blocked).toBe(true)
    expect(redLines(page)).toEqual(['ib_difference_reread_failed Filen kunde inte läsas.'])
    parsed = () => json(200, file(2026, moved))
    await back()
    expect(onScreen('onMappingChange')).toBe(true)
    await goOn()
    await settle()
    expect(step('onExecute')).toMatchObject({ comparisonHolds: true, blocked: false })
    expect(redLines(page)).toEqual([])
    await page.unmount()
  })
})

describe('accounts that differ and cannot be booked', () => {
  const finished = (overrides: Partial<OpeningBalanceContinuity> = {}) => continuity({ booking: 'finished_year', ...overrides })
  const inThePreview = 'onCreateAccounts'
  const inTheLastStep = 'onExecute'

  it('are acknowledged once: what is ticked in the preview is ticked in the last step, and the other way', async () => {
    parsed = () => json(200, file(2026, finished()))
    const { page, step, pick, goOn, back } = await openWizard()
    await pick('2026.se')
    expect(step(inThePreview).differencesSeen).toBe(false)
    await page.act(() => step(inThePreview).onDifferencesSeen(true))
    expect(step(inThePreview).differencesSeen).toBe(true)
    await goOn()
    expect(step(inTheLastStep).differencesSeen).toBe(true)
    await page.act(() => step(inTheLastStep).onDifferencesSeen(false))
    expect(step(inTheLastStep).differencesSeen).toBe(false)
    await back()
    expect(step(inThePreview).differencesSeen).toBe(false)
    await page.unmount()
  })

  it.each([
    ['the same', {}, true],
    ['another amount', { differences: [{ account: '2350', file: -600, books: -1000, difference: -400 }, { account: '2390', file: -300, books: 0, difference: 300 }] }, false],
  ] as const)('are asked about anew when the comparison is read again, unless it finds %s', async (_what, found, stays) => {
    parsed = (form) => json(200, { ...file(2026, finished(form.has('mappings') ? { ...found, differences: [...(('differences' in found) ? found.differences : continuity().differences)] } : {})), mappings: UNSURE })
    const { page, step, settle, pick, goOn, remap } = await openWizard()
    await pick('2026.se')
    await page.act(() => step(inThePreview).onDifferencesSeen(true))
    await goOn()
    await remap('1930', '1940')
    await goOn()
    await settle()
    expect(rereads()).toHaveLength(1)
    expect(step(inTheLastStep)).toMatchObject({ comparisonHolds: true, differencesSeen: stays })
    await page.unmount()
  })

  it('are another file\'s own, also when they are the same', async () => {
    parsed = (form) => json(200, file(form.get('filename') === '2026.se' ? 2026 : 2027, finished()))
    const { page, step, pick } = await openWizard()
    await pick('2026.se')
    await page.act(() => step(inThePreview).onDifferencesSeen(true))
    await page.act(() => step(inThePreview).onBack())
    await pick('2027.se')
    expect(step(inThePreview)).toMatchObject({ preview: { fiscalYearStart: '2027-01-01' }, differencesSeen: false })
    await page.unmount()
  })
})

describe('several files at once', () => {
  const nothing = continuity({ booking: undefined, differences: [] })
  const answers = (of: object = {}) => (form: FormData) =>
    json(200, { ...(form.get('filename') === '2025.se' ? file(2025, continuity()) : file(2026, nothing)), ...of })

  it('sends the approved rows with the first only', async () => {
    parsed = answers()
    const { page, step, settle, pick, goOn, execute } = await openWizard()
    await pick('2026.se', '2025.se')
    await goOn()
    await execute({ bookOpeningBalanceDifference: ROWS })
    await page.act(() => step('onCompleted').onCompleted({ success: true, journalEntriesCreated: 1 }))
    await settle()
    expect(executed().map(({ form }) => form.get('filename'))).toEqual(['2025.se', '2026.se'])
    const [first, second] = executed().map(optionsOf)
    expect(first.bookOpeningBalanceDifference).toEqual(ROWS)
    expect(second).toEqual({ ...first, bookOpeningBalanceDifference: undefined })
    expect(second).not.toHaveProperty('bookOpeningBalanceDifference')
    await page.unmount()
  })

  it('has the first one\'s comparison read again when an account gets another target', async () => {
    parsed = answers({ mappings: UNSURE })
    const { page, step, settle, pick, goOn, remap } = await openWizard()
    await pick('2026.se', '2025.se')
    await goOn()
    await remap('2390', '2399')
    await goOn()
    await settle()
    expect(rereads().map(({ form }) => form.get('storagePath'))).toEqual(['c1/2025.se'])
    expect(step('onExecute')).toMatchObject({ comparisonHolds: true, blocked: false })
    await page.unmount()
  })
})
