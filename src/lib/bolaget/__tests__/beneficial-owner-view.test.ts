import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'

const { supabase, enqueue, reset } = createQueuedMockSupabase()

vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => supabase }))
vi.mock('../people', () => ({
  loadRegisterParties: async (_companyId: string, ids: string[]) =>
    new Map(ids.filter((id) => id in PEOPLE).map((id) => [id, { party_id: id, name: PEOPLE[id]!.name, kind: PEOPLE[id]!.kind }])),
}))
vi.mock('../share-register', () => ({ loadShareRegisterData: async (_ctx: unknown, asOf: string | null) => registerOn(asOf ?? '2026-10-29') }))

import { loadBeneficialOwnerView } from '../beneficial-owners'
import { replayShareRegister, summarizeHoldings } from '../register-state'
import type { ShareClass, ShareEvent } from '../types'
import type { OperationContext } from '@/lib/operations/types'

const PEOPLE: Record<string, { name: string; kind: 'person' | 'company' }> = {
  holding: { name: 'Ek Holding AB', kind: 'company' },
  other: { name: 'Al Invest AB', kind: 'company' },
  anna: { name: 'Anna Ek', kind: 'person' },
  bo: { name: 'Bo Ek', kind: 'person' },
}
const CLASS_A = { id: 'class-a', code: 'A', name: null, votes_per_share: 1 } as ShareClass
const ctx = { supabase, companyId: 'company-1', userId: 'user-1', log: { warn: vi.fn() } } as unknown as OperationContext

let events: ShareEvent[] = []

function registerOn(day: string) {
  const replay = replayShareRegister(events, day, { notes: 'collect' })
  const parties = new Map(Object.entries(PEOPLE).map(([id, p]) => [id, { party_id: id, ...p }]))
  return { as_of: day, classes: [CLASS_A], events, replay, summary: summarizeHoldings(replay.ranges, [CLASS_A]), parties }
}

/** An aktiebok entry over the shares given, entered (created) on the day it is dated unless said otherwise. */
function entry(n: number, kind: 'bildande' | 'overlatelse', day: string, from: string | null, to: string, shares: [number, number], entered = day): ShareEvent {
  return {
    id: `e${n}`, event_number: n, event_date: day, kind, share_class_id: 'class-a', from_party_id: from, to_party_id: to,
    range_start: shares[0], range_end: shares[1], created_at: `${entered}T10:00:00.000Z`,
  } as ShareEvent
}

function enqueueConfirmed(owners: Array<{ id: string; control: string }>, assessedOn = '2026-03-01') {
  enqueue({
    data: owners.map((o) => ({ id: `role-${o.id}`, party_id: o.id, role: 'verklig_huvudman', valid_from: assessedOn, valid_to: null, source: 'person', details: { control: o.control } })),
  })
  enqueue({
    data: [{ id: 'as-1', assessed_on: assessedOn, basis: 'Aktieboken', conclusion: owners.length > 0 ? 'owners_identified' : 'no_beneficial_owner', owners: [], changed: false, created_at: `${assessedOn}T12:00:00.000Z` }],
  })
}

beforeEach(() => {
  reset()
  events = [entry(1, 'bildande', '2020-01-10', null, 'holding', [1, 100])]
})

describe('loadBeneficialOwnerView: when a new assessment is due', () => {
  it('is not due when the person behind the holding company is the one confirmed', async () => {
    // The founder moved the shares to a holding company; the aktiebok was entered shortly before the assessment.
    events = [entry(1, 'bildande', '2019-03-15', null, 'anna', [1, 1000], '2026-02-28'), entry(2, 'overlatelse', '2022-05-20', 'anna', 'holding', [1, 1000], '2026-02-28')]
    enqueueConfirmed([{ id: 'anna', control: 'indirect' }])
    const view = await loadBeneficialOwnerView(ctx)
    expect(view.proposal.owners).toEqual([])
    expect(view.proposal.indirect.map((c) => c.party_id)).toEqual(['holding'])
    expect(view.confirmed.map((c) => c.party_id)).toEqual(['anna'])
    expect(view.differs).toBe(false)
  })

  it('is not due when relatives with a quarter or less each were confirmed together', async () => {
    events = [
      entry(1, 'bildande', '2020-01-10', null, 'anna', [1, 20]),
      entry(2, 'bildande', '2020-01-10', null, 'bo', [21, 40]),
      entry(3, 'bildande', '2020-01-10', null, 'other', [41, 60]),
      entry(4, 'bildande', '2020-01-10', null, 'holding', [61, 80]),
    ]
    enqueueConfirmed([{ id: 'anna', control: 'votes' }, { id: 'bo', control: 'votes' }])
    expect((await loadBeneficialOwnerView(ctx)).differs).toBe(false)
  })

  it('is due when the holding company has sold to another company since', async () => {
    events.push(entry(2, 'overlatelse', '2026-06-01', 'holding', 'other', [1, 100]))
    enqueueConfirmed([{ id: 'anna', control: 'indirect' }])
    expect((await loadBeneficialOwnerView(ctx)).differs).toBe(true)
  })

  it('is due when a sale from before the assessment was entered after it', async () => {
    events.push(entry(2, 'overlatelse', '2025-06-01', 'holding', 'other', [1, 100], '2026-06-01'))
    enqueueConfirmed([{ id: 'anna', control: 'indirect' }])
    expect((await loadBeneficialOwnerView(ctx)).differs).toBe(true)
  })

  it('is due when a person confirmed for their own shares has sold them since', async () => {
    events = [entry(1, 'bildande', '2020-01-10', null, 'anna', [1, 100]), entry(2, 'overlatelse', '2026-06-01', 'anna', 'holding', [1, 100])]
    enqueueConfirmed([{ id: 'anna', control: 'votes' }])
    expect((await loadBeneficialOwnerView(ctx)).differs).toBe(true)
  })

  it('is due when a person with more than a quarter is not confirmed, whoever else is', async () => {
    events = [entry(1, 'bildande', '2020-01-10', null, 'holding', [1, 60]), entry(2, 'bildande', '2020-01-10', null, 'bo', [61, 100])]
    enqueueConfirmed([{ id: 'anna', control: 'indirect' }])
    expect((await loadBeneficialOwnerView(ctx)).differs).toBe(true)
  })

  it('is due while nothing has been assessed', async () => {
    enqueue({ data: [] })
    enqueue({ data: [] })
    expect((await loadBeneficialOwnerView(ctx)).differs).toBe(true)
  })
})
