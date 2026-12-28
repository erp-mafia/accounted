/**
 * The year-end step "Dispositioner" while it waits for the server. What the
 * user has chosen or typed stays through every new answer, and what the cards
 * show is what "Bokför valda dispositioner" books. The step runs as in the
 * page; the server here holds what is saved and answers with it.
 */
import { isDeepStrictEqual } from 'node:util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { control, drawn, json, textOf, type Drawn, type Page } from '@/tests/drawn'
import { renderHook } from '@/tests/render-hook'

vi.mock('next-intl', () => {
  const t = (key: string) => key
  return { useTranslations: () => t, useLocale: () => 'sv' }
})
vi.mock('@/components/ui/use-toast', () => {
  const toast = () => {}
  return { useToast: () => ({ toast }) }
})
vi.mock('@/components/ui/viewer-lock', () => ({ useViewerLock: () => ({ canWrite: true, lockedTitle: undefined }) }))

import { DispositionsStep } from '../DispositionsStep'

/** What is saved, and what the year allows, as each answer reads it when the request arrives. */
let saved: { cost: number; meal: boolean }
let proposals: Array<Record<string, unknown>>
let booked: Array<Record<string, unknown>>
/** What an answer waits for on its way back. */
let onItsWay: Promise<void>

const avsattning = (amount: number) => ({ kind: 'periodiseringsfond_avsattning', label: 'Avsättning', amount, lines: [], warnings: [] })
const bolagsskatt = { kind: 'bolagsskatt', label: 'Bolagsskatt', amount: 20_600, lines: [], warnings: [] }

const answer = () => ({
  entityType: 'aktiebolag',
  fiscalPeriod: { id: 'period-1', period_start: '2025-01-01', period_end: '2025-12-31' },
  netResultBefore: 100_000,
  taxAdjustments: {
    items: [
      { sourceKey: 'account:6072', source: 'detected', accountNumber: '6072', amount: 10_000, included: saved.meal },
      { sourceKey: 'manual:non_deductible_expenses', source: 'manual', accountNumber: null, amount: saved.cost, included: saved.cost > 0 },
    ],
  },
  proposals,
})

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  saved = { cost: 0, meal: true }
  proposals = [avsattning(25_000), bolagsskatt]
  booked = []
  onItsWay = Promise.resolve()
  vi.stubGlobal('fetch', async (_path: string, { method, body, signal }: RequestInit = {}) => {
    const sent = body ? JSON.parse(String(body)) : null
    const adjustments = (input: { manualAdjustments: { nonDeductibleExpenses: number }; detectedAccounts: Record<string, boolean> }) => ({
      cost: input.manualAdjustments.nonDeductibleExpenses,
      meal: input.detectedAccounts['6072'],
    })
    const outOfDate = sent?.shownAdjustments && !isDeepStrictEqual(adjustments(sent.shownAdjustments), saved)
    if (method === 'PUT' && !outOfDate) saved = adjustments(sent)
    if (method === 'POST' && !outOfDate) booked.push(...sent.items)
    const response = outOfDate ? json(409, { error: { code: 'TAX_ADJUSTMENTS_CHANGED', message: 'Ändrat' } }) : json(200, { data: answer() })
    await onItsWay
    signal?.throwIfAborted()
    return response
  })
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

/** Holds every answer to what is asked from now on, until the returned function is called. */
function hold(): () => void {
  let arrive = () => {}
  onItsWay = new Promise((resolve) => (arrive = resolve))
  return () => {
    onItsWay = Promise.resolve()
    arrive()
  }
}

async function open() {
  const page: Page = await renderHook(() => DispositionsStep({ periodId: 'period-1', onBack: () => {}, onContinue: () => {} }), undefined)
  const element = (has: (props: Drawn['props']) => unknown) => drawn(page.current).find((el) => has(el.props))!
  const adjustments = () => element((props) => props.draft && props.onSave).props
  const card = (kind: string) => element((props) => props.proposal?.kind === kind)
  const amountField = (kind: string) => drawn((card(kind).type as (props: unknown) => unknown)(card(kind).props)).find((el) => el.props.id === `amount-${kind}`)!
  // The test's t answers with the key: the button is dispositions_tax_basis.step_post_selected.
  const book = () => control(page, 'step_post_selected')
  return {
    cost: () => adjustments().draft.nonDeductibleExpenses,
    ticked: () => adjustments().draft.detectedAccounts['6072'],
    untick: () => page.act(() => adjustments().onChange({ ...adjustments().draft, detectedAccounts: { '6072': false } })),
    says: (text: string) => adjustments().error === text || drawn(page.current).some((el) => textOf(el) === text),
    typeCost: (value: string) => page.act(() => adjustments().onChange({ ...adjustments().draft, nonDeductibleExpenses: value })),
    save: () => page.act(() => adjustments().onSave()),
    choice: (kind: string) => card(kind).props,
    choose: (kind: string, accept: boolean) => page.act(() => card(kind).props.onChange({ accept })),
    amount: (kind: string) => amountField(kind).props.value,
    typeAmount: (kind: string, value: string) => page.act(() => amountField(kind).props.onChange({ target: { value } })),
    /** The depreciation above the cards is booked: the step reads everything again. */
    depreciationBooked: () => page.act(() => element((props) => props.onPosted).props.onPosted()),
    waits: () => book().props.disabled,
    book: () => page.act(() => book().props.onClick()),
    /** Past the pause before the tax is computed again, and whatever is on its way. */
    settle: (work: () => void = () => {}) => page.act(async () => {
      work()
      await vi.advanceTimersByTimeAsync(400)
    }),
    close: () => page.unmount(),
  }
}

describe('the skattemässiga justeringar while an answer is on its way', () => {
  it('keeps a field changed back while its save runs, as not saved', async () => {
    const page = await open()
    await page.typeCost('500')
    const arrive = hold()
    await page.save()
    await page.typeCost('0')
    await page.settle(arrive)
    expect(saved.cost).toBe(500)
    expect([page.cost(), page.waits()]).toEqual(['0', true])

    await page.save()
    expect(saved.cost).toBe(0)
    expect(page.waits()).toBe(false)
    await page.close()
  })

  it('shows what was saved, not an answer that was read before it', async () => {
    const page = await open()
    const arrive = hold()
    await page.choose('periodiseringsfond_avsattning', false)
    await page.settle()
    onItsWay = Promise.resolve()
    await page.typeCost('3000')
    await page.save()
    await page.settle(arrive)
    expect([page.cost(), page.waits()]).toEqual(['3000', false])
    await page.close()
  })

  it('shows the amount a colleague saved where the user only wrote the old one another way', async () => {
    saved.cost = 3_000
    const page = await open()
    await page.typeCost('3000.0')
    expect(page.cost()).toBe('3000.0')
    saved.cost = 5_000
    await page.choose('periodiseringsfond_avsattning', false)
    await page.settle()
    expect([page.cost(), page.waits()]).toEqual(['5000', false])
    await page.close()
  })
})

describe('a page that is out of date', () => {
  it('is refused, reads again and keeps what the user has changed', async () => {
    const page = await open()
    saved.cost = 2_000
    await page.untick()
    await page.save()
    expect([page.says('Ändrat'), page.waits()]).toEqual([true, true])
    expect(saved).toEqual({ cost: 2_000, meal: true })

    await page.settle()
    expect([page.cost(), page.ticked(), page.waits()]).toEqual(['2000', false, true])
    await page.save()
    expect(saved).toEqual({ cost: 2_000, meal: false })
    expect(page.waits()).toBe(false)
    await page.close()
  })

  it('books nothing until it has shown what a colleague saved', async () => {
    const page = await open()
    saved.meal = false
    await page.book()
    expect([page.says('Ändrat'), page.waits(), booked.length]).toEqual([true, true, 0])

    await page.settle()
    expect([page.ticked(), page.waits()]).toEqual([false, false])
    await page.book()
    expect(booked).toContainEqual({ kind: 'bolagsskatt' })
    await page.close()
  })
})

describe('a choice on a card whose proposal has changed since', () => {
  it('shows and books the most the year allows when the amount typed is above it', async () => {
    const page = await open()
    await page.typeAmount('periodiseringsfond_avsattning', '40000')
    await page.settle()
    expect(page.amount('periodiseringsfond_avsattning')).toBe(25_000)

    proposals = [avsattning(5_000), bolagsskatt]
    await page.typeCost('3000')
    await page.save()
    await page.settle()
    expect(page.amount('periodiseringsfond_avsattning')).toBe(5_000)
    await page.book()
    expect(booked).toContainEqual({ kind: 'periodiseringsfond_avsattning', desiredAmount: 5_000 })
    await page.close()
  })

  it('books a return of överavskrivningar that has become mandatory, in full, where an increase was left out', async () => {
    const overavskrivningar = (signedAmount: number) => ({
      kind: 'overavskrivningar', label: 'Överavskrivningar', amount: Math.abs(signedAmount), signedAmount, required: signedAmount < 0, lines: [], warnings: [],
    })
    proposals = [overavskrivningar(8_000), bolagsskatt]
    const page = await open()
    await page.typeAmount('overavskrivningar', '2000')
    await page.choose('overavskrivningar', false)
    await page.settle()

    proposals = [overavskrivningar(-6_000), bolagsskatt]
    await page.depreciationBooked()
    await page.settle()
    expect(page.choice('overavskrivningar')).toMatchObject({ accept: true, lockedSkip: true })
    await page.book()
    expect(booked).toContainEqual({ kind: 'overavskrivningar', additionalAmount: -6_000 })
    await page.close()
  })
})
