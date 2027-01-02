/**
 * The year-end step of a sole trader's declaration when what is saved for the
 * year cannot be read. An empty form in its place reads as nothing saved, and
 * what is typed in it is never saved. The step runs as in the page; the server
 * here holds what is saved.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LoadError } from '@/components/ui/empty-state'
import { control, drawn, json, type as typeIn, type Page } from '@/tests/drawn'
import { renderHook } from '@/tests/render-hook'

vi.mock('next-intl', () => {
  const t = (key: string) => key
  return { useTranslations: () => t, useLocale: () => 'sv' }
})

import { EfDeclarationSection } from '../EfDeclarationSection'

/** What is saved for the year. */
let saved: Record<string, unknown>
/** How a read of it ends before the server has answered with it; null when it does. */
let readFails: (() => Response) | null

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  saved = { verksamhetensArt: 'Snickeri', kapitalunderlag: 120_000 }
  readFails = null
  vi.stubGlobal('fetch', async (path: string, { method, body }: RequestInit = {}) => {
    if (!path.endsWith('/ef-declaration/inputs')) {
      return json(200, { data: { bookedSurplus: 100_000, items: [], postedEntryCount: 1, inputWarnings: [] } })
    }
    if (method === 'PUT') saved = JSON.parse(String(body))
    else if (readFails) return readFails()
    return json(200, { data: { inputs: saved, source: 'saved' } })
  })
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

async function open() {
  const page: Page = await renderHook(
    () => EfDeclarationSection({ fiscalPeriodId: 'period-1', bookedSurplus: 100_000, fiscalYear: 2026 }),
    undefined,
  )
  const fields = () => drawn(page.current).filter((el) => el.props.onChange)
  const failure = () => drawn(page.current).find((el) => el.type === LoadError)
  return {
    page,
    fields,
    failure,
    art: () => control(page, 'ne-verksamhetens-art', 0, 'onChange').props.value,
    /** Past the pause before what was typed is saved. */
    settle: () => page.act(async () => void (await vi.advanceTimersByTimeAsync(1_000))),
  }
}

describe('the saved answers of the declaration cannot be read', () => {
  it.each([
    ['the server answers with an error', () => json(500, { error: { code: 'INTERNAL_ERROR' } })],
    ['the connection is gone', () => { throw new TypeError('Failed to fetch') }],
  ])('says so in place of an empty form when %s', async (_how, fails) => {
    readFails = fails
    const step = await open()
    await step.settle()
    expect(step.failure()).toBeDefined()
    expect(step.fields()).toEqual([])
    await step.page.unmount()
  })

  it('reads them again on the button, and saves what is typed from then on', async () => {
    readFails = () => json(500, { error: { code: 'INTERNAL_ERROR' } })
    const step = await open()
    readFails = null
    await step.page.act(() => step.failure()!.props.onRetry())
    expect([step.failure(), step.art()]).toEqual([undefined, 'Snickeri'])

    await typeIn(step.page, 'ne-verksamhetens-art', 'Måleri')
    await step.settle()
    expect(saved).toEqual({ verksamhetensArt: 'Måleri', kapitalunderlag: 120_000 })
    await step.page.unmount()
  })
})
