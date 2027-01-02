/**
 * The INK2 page asks the upplysningar om årsredovisningen itself (INK2S
 * 8040/8041 and 8044/8045). The year-end step that also asks them opens only
 * while the year can be closed, and the declaration is made after that. The
 * page runs as in the app; the server here holds the answers.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { drawn, json } from '@/tests/drawn'
import { renderHook } from '@/tests/render-hook'

vi.mock('next-intl', () => {
  const t = Object.assign((key: string) => key, { rich: (key: string) => key })
  return { useTranslations: () => t, useLocale: () => 'sv' }
})
vi.mock('@/lib/hooks/use-can-write', () => ({ useCanWrite: () => ({ canWrite: true }) }))
vi.mock('@/components/reports/IncomeTaxSkatteverketStatus', () => ({
  IncomeTaxSkatteverketStatus: () => null,
  useYearAtSkatteverket: () => ({ overview: null }),
}))
vi.mock('@/components/reports/IncomeTaxSteps', () => ({
  IncomeTaxStepBar: () => null,
  IncomeTaxStepper: () => null,
  PassedChecks: () => null,
  StepPanel: () => null,
  useIncomeTaxStep: () => ({ step: 1, goTo: () => {}, next: () => {}, reviewed: false, stepperRef: { current: null } }),
}))

import { INK2DeclarationView } from '../INK2DeclarationView'
import { Ink2UpplysningQuestions } from '../Ink2UpplysningQuestions'

const PERIOD_ID = '11111111-1111-4111-8111-111111111111'

/** The saved field codes. */
let saved: Record<string, true>
let declarationsRead: number

const declaration = () => ({
  fiscalYear: { id: PERIOD_ID, name: '2025', start: '2025-01-01', end: '2025-12-31', isClosed: true },
  companyInfo: {},
  fieldTableEdition: '2025P4',
  ink2: {},
  ink2r: {},
  ink2s: {},
  breakdown: {},
  totals: {},
  unmappedAccounts: [],
  shareSales: { sales: [], figures: [] },
  confirmedFigures: [],
  arsredovisningUpplysningar: { uppdragstagare: null, revision: null },
  warnings: [],
  sruBlockers: [],
  passedChecks: [],
})

beforeEach(() => {
  saved = {}
  declarationsRead = 0
  vi.stubGlobal('fetch', async (path: string, { method, body }: RequestInit = {}) => {
    if (path.startsWith('/api/reports/ink2/inputs')) {
      if (method === 'PATCH') {
        for (const [code, value] of Object.entries(JSON.parse(String(body)).field_values)) {
          if (value === null) delete saved[code]
          else saved[code] = true
        }
      }
      return json(200, { data: { fieldValues: { ...saved }, suggestions: { revision: null } } })
    }
    declarationsRead += 1
    return json(200, { data: declaration() })
  })
})
afterEach(() => vi.unstubAllGlobals())

describe('the INK2 page of a closed year', () => {
  it('asks the upplysningar om årsredovisningen in Kontrollera, and reads the declaration again after an answer', async () => {
    const page = await renderHook(() => INK2DeclarationView({ periodId: PERIOD_ID }), undefined)
    const kontrollera = drawn(page.current).find((el) => el.props.step === 1 && el.props.active !== undefined)
    const questions = drawn(kontrollera).find((el) => el.type === Ink2UpplysningQuestions)
    expect(questions?.props.periodId).toBe(PERIOD_ID)

    expect(declarationsRead).toBe(1)
    await page.act(() => questions!.props.onSaved())
    expect(declarationsRead).toBe(2)
    await page.unmount()
  })
})

describe('the questions', () => {
  it('save one answer at a time, its box ticked and its twin cleared, and tell the page', async () => {
    saved = { '8041': true, '8045': true }
    const onSaved = vi.fn()
    const page = await renderHook(() => Ink2UpplysningQuestions({ periodId: PERIOD_ID, onSaved }), undefined)
    const button = (question: number, yes: boolean) =>
      drawn(page.current).filter((el) => el.props['aria-pressed'] !== undefined)[question * 2 + (yes ? 0 : 1)]
    expect(button(0, false).props['aria-pressed']).toBe(true)

    await page.act(() => button(0, true).props.onClick())
    expect(saved).toEqual({ '8040': true, '8045': true })
    expect(button(0, true).props['aria-pressed']).toBe(true)
    expect(onSaved).toHaveBeenCalledTimes(1)
    await page.unmount()
  })

  it('tell the page nothing when the answer was not saved', async () => {
    const onSaved = vi.fn()
    const page = await renderHook(() => Ink2UpplysningQuestions({ periodId: PERIOD_ID, onSaved }), undefined)
    vi.stubGlobal('fetch', async () => json(409, { error: { code: 'CONFLICT', message: 'Ändrat' } }))
    await page.act(() => drawn(page.current).find((el) => el.props['aria-pressed'] !== undefined)!.props.onClick())
    expect(onSaved).not.toHaveBeenCalled()
    await page.unmount()
  })
})
