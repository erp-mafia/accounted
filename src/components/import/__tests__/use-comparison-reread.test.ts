/**
 * An account given another target after the preview has its opening balance on
 * another account, so the wizard reads the comparison with the books again
 * before the import can start (use-comparison-reread.ts).
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { held, json } from '@/tests/drawn'
import { renderHook } from '@/tests/render-hook'
import type { AccountMapping, OpeningBalanceContinuity } from '@/lib/import/types'

vi.mock('next-intl', () => ({ useLocale: () => 'sv' }))

import { useComparisonReread } from '../use-comparison-reread'

const mapping = (sourceAccount: string, targetAccount: string): AccountMapping =>
  ({ sourceAccount, sourceName: '', targetAccount, targetName: '', confidence: 1, matchType: 'exact', isOverride: false })
const SUGGESTED = [mapping('1510', '1510'), mapping('2390', '2390'), mapping('6990', '6990')]
const CHANGED = [mapping('1510', '1510'), mapping('2390', '2399'), mapping('6990', '6990')]
const CHANGED_AGAIN = [mapping('1510', '1510'), mapping('2390', '2393'), mapping('6990', '6990')]
const read = (account: string): OpeningBalanceContinuity => ({
  carriedForward: true, booking: 'offered', sourceEdits: [], missingYears: [], noVouchers: false,
  differences: [{ account, file: -400, books: 0, difference: 400 }],
})
const answer = (continuity?: OpeningBalanceContinuity) => json(200, { preview: { openingBalanceContinuity: continuity } })

const asked: Array<{ url: string; mappings: AccountMapping[]; form: FormData; signal: AbortSignal }> = []
let answers: Array<Promise<Response>> = []
const onRead = vi.fn()
const base = { active: true, storagePath: 'c1/fil.se', filename: 'fil.se', measuredThrough: SUGGESTED, mappings: CHANGED, onRead }

async function wizard(props: Partial<typeof base> = {}) {
  const hook = await renderHook(useComparisonReread, { ...base, ...props })
  const settle = () => hook.act(() => new Promise<void>((done) => setTimeout(done, 0)))
  return { hook, settle, again: (changed: Partial<typeof base>) => hook.render({ ...base, ...props, ...changed }) }
}

beforeEach(() => {
  asked.length = 0
  answers = []
  onRead.mockClear()
  vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
    const form = init.body as FormData
    asked.push({ url, form, mappings: JSON.parse(String(form.get('mappings'))), signal: init.signal! })
    return answers.shift()
  })
})
afterEach(() => vi.unstubAllGlobals())

it('is stale until the comparison is read through the new mapping', async () => {
  const first = held()
  answers = [first.answer]
  const { hook, settle, again } = await wizard()
  expect(hook.current).toEqual({ stale: true, failure: null })
  expect(asked).toHaveLength(1)
  expect(asked[0]).toMatchObject({ url: '/api/import/sie/parse', mappings: CHANGED })
  expect([asked[0].form.get('storagePath'), asked[0].form.get('filename')]).toEqual(['c1/fil.se', 'fil.se'])

  first.give(answer(read('2399')))
  await settle()
  expect(onRead.mock.calls).toEqual([[read('2399'), CHANGED]])
  await again({ measuredThrough: CHANGED })
  expect(hook.current).toEqual({ stale: false, failure: null })
  expect(asked).toHaveLength(1)
  await hook.unmount()
})

it.each([
  ['the mapping it was measured through', { mappings: SUGGESTED }],
  ['accounts left out of the import', { mappings: SUGGESTED.slice(0, 2) }],
  ['a VAT code', { mappings: SUGGESTED.map((m) => ({ ...m, vatTreatmentReviewed: true })) }],
  ['another step than the review, or an append', { active: false }],
])('reads nothing for %s', async (_, props) => {
  const { hook } = await wizard(props)
  expect(hook.current).toEqual({ stale: false, failure: null })
  expect(asked).toEqual([])
  await hook.unmount()
})

it('stays stale and says why when it cannot be read, and reads again when the review is opened again', async () => {
  answers = [Promise.resolve(json(500, { error: { code: 'X', message: 'Filen kunde inte läsas.' } })), Promise.resolve(answer(undefined)), held().answer]
  const { hook, settle, again } = await wizard()
  await settle()
  expect(hook.current).toEqual({ stale: true, failure: 'Filen kunde inte läsas.' })

  // The route answers without a comparison when the books could not be read.
  await again({ active: false })
  expect(hook.current).toEqual({ stale: false, failure: null })
  await again({ active: true })
  await settle()
  expect(hook.current).toEqual({ stale: true, failure: '' })
  expect(onRead).not.toHaveBeenCalled()

  await again({ active: false })
  await again({ active: true })
  expect(asked).toHaveLength(3)
  expect(hook.current).toEqual({ stale: true, failure: null })
  await hook.unmount()
})

it('uses only the answer for the mapping as it is now', async () => {
  const [first, second] = [held(), held()]
  answers = [first.answer, second.answer]
  const { hook, settle, again } = await wizard()
  await again({ mappings: CHANGED_AGAIN })
  expect(asked.map((request) => request.signal.aborted)).toEqual([true, false])
  first.give(answer(read('2399')))
  second.give(answer(read('2393')))
  await settle()
  expect(onRead.mock.calls).toEqual([[read('2393'), CHANGED_AGAIN]])
  await hook.unmount()
})

it('does not call the read it gave up on itself a failure', async () => {
  let abort!: (reason: Error) => void
  answers = [new Promise<Response>((_, reject) => (abort = reject)), held().answer]
  const { hook, settle, again } = await wizard()
  await again({ mappings: CHANGED_AGAIN })
  abort(new DOMException('This operation was aborted', 'AbortError'))
  await settle()
  expect(hook.current).toEqual({ stale: true, failure: null })
  await hook.unmount()
})
