import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { drawn, held, json, type Page } from '@/tests/drawn'
import { renderHook } from '@/tests/render-hook'

vi.mock('next-intl', () => {
  const t = (key: string) => key
  return { useTranslations: () => t, useLocale: () => 'sv' }
})
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: () => {} }) }))
vi.mock('@/components/pending-operations/use-account-names', () => ({ useAccountNamesSource: () => new Map() }))
vi.mock('@/lib/attribution/use-attribution', () => ({ useAttribution: () => ({ format: () => null }) }))

import { NO_APPROVAL_RESULTS, type ApprovalResults } from '@/components/pending-operations/approval-results'
import type { StageContext } from '../stage-context'
import ProposalStage from '../stages/ProposalStage'

const PROPOSAL = {
  id: 'op', status: 'pending', operation_type: 'categorize_transaction', title: 'Kontera: Telia', params: {}, preview_data: {}, risk_level: 'low', actor_type: 'user', created_at: '2026-12-01T10:00:00Z',
}

/** What the page holds for its stages and its list. */
let results: ApprovalResults
let approving: Set<string>
const page = {
  read: { proposals: new Map([['op', PROPOSAL]]) },
  handled: async () => {},
  setApproving: (id: string, on: boolean) => {
    approving = new Set(on ? [id] : [])
  },
  setApprovalFailure: (id: string, failure: ApprovalResults[string] | null) => {
    const { [id]: _, ...others } = results
    results = failure ? { ...others, [id]: failure } : others
  },
}
const stage = () => renderHook(() => ProposalStage({ operationId: 'op', ctx: { ...page, approvalResults: results, approving } as unknown as StageContext }), undefined)
const primary = (open: Page) => drawn(open.current).find((el) => el.props.primary)!.props.primary
const approve = (open: Page) => open.act(() => void primary(open).onClick())
/** The refusal in place of the question's own reason line. */
const reasonLine = (open: Page) => drawn(drawn(open.current).find((el) => el.props.evidence)!.props.evidence).filter((el) => el.type === 'p').map((el) => el.props.children[0])

beforeEach(() => {
  results = NO_APPROVAL_RESULTS
  approving = new Set()
})
afterEach(() => {
  vi.unstubAllGlobals()
})

it('an approval refused after the person had stepped on is held for its row, and said when the proposal is opened again', async () => {
  const { answer, give } = held()
  vi.stubGlobal('fetch', () => answer)
  const open = await stage()
  await approve(open)
  await open.unmount()
  // Opened again before the answer: a second approval beside the first could be answered first, and its refusal lost.
  const meanwhile = await stage()
  expect(primary(meanwhile).disabled).toBe(true)
  await meanwhile.unmount()
  await open.act(() => give(json(409, { error: { code: 'PERIOD_LOCKED', message: 'Perioden är låst.' } })))
  expect(results).toEqual({ op: { kind: 'refused', message: expect.any(String) } })

  const again = await stage()
  expect(primary(again).disabled).toBe(false)
  expect(reasonLine(again)).toEqual([results.op.message])
  vi.stubGlobal('fetch', () => new Promise(() => {}))
  await approve(again)
  expect(results).toEqual({})
  await again.unmount()
})

it('an approval that got no answer says that, not that it was refused', async () => {
  vi.stubGlobal('fetch', () => Promise.reject(new TypeError('Failed to fetch')))
  const open = await stage()
  await approve(open)
  expect(results).toEqual({ op: { kind: 'network', message: 'approve_no_answer' } })
  await open.unmount()
})
