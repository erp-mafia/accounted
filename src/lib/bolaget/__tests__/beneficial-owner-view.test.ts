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
  cia: { name: 'Cia Al', kind: 'person' },
  dan: { name: 'Dan Ek', kind: 'person' },
}
const CLASS_A = { id: 'class-a', code: 'A', name: null, votes_per_share: 1 } as ShareClass
const CLASS_B = { id: 'class-b', code: 'B', name: null, votes_per_share: 1 } as ShareClass
const ctx = { supabase, companyId: 'company-1', userId: 'user-1', log: { warn: vi.fn() } } as unknown as OperationContext

let events: ShareEvent[] = []
let classes: ShareClass[] = [CLASS_A]

function registerOn(day: string) {
  const replay = replayShareRegister(events, day, { notes: 'collect' })
  const parties = new Map(Object.entries(PEOPLE).map(([id, p]) => [id, { party_id: id, ...p }]))
  return { as_of: day, classes, events, replay, summary: summarizeHoldings(replay.ranges, classes), parties }
}

/** An aktiebok entry over the shares given, entered (created) on the day it is dated unless said otherwise. */
function entry(n: number, kind: 'bildande' | 'overlatelse', day: string, from: string | null, to: string, shares: [number, number], entered = day): ShareEvent {
  return {
    id: `e${n}`, event_number: n, event_date: day, kind, share_class_id: 'class-a', from_party_id: from, to_party_id: to,
    range_start: shares[0], range_end: shares[1], created_at: `${entered}T10:00:00.000Z`,
  } as ShareEvent
}

/** What the database enters when the votes per share of a class are changed (share_classes_note_change). */
function votesNote(n: number, day: string): ShareEvent {
  return { id: `e${n}`, event_number: n, event_date: day, kind: 'anteckning', note: 'Aktieslag A: röstvärdet ändrat från 10 till 1.', created_at: `${day}T10:00:00.000Z` } as ShareEvent
}

/** Two relatives and two companies with a quarter each. */
function fourQuarters(): ShareEvent[] {
  return ['anna', 'bo', 'other', 'holding'].map((to, i) => entry(i + 1, 'bildande', '2020-01-10', null, to, [i * 20 + 1, (i + 1) * 20]))
}

interface Confirmed { id: string; control: string; votes_pct?: number }

/**
 * The persons in force and the assessment that confirmed them, which records
 * each one's own share of the votes on that day. `assessed` is given when the
 * assessment names others than the roles in force, `madeOn` when it was made
 * later than the day it is dated.
 */
function enqueueConfirmed(owners: Confirmed[], assessed: Confirmed[] = owners, madeOn = '2026-03-01') {
  const assessedOn = '2026-03-01'
  enqueue({
    data: owners.map((o) => ({ id: `role-${o.id}`, party_id: o.id, role: 'verklig_huvudman', valid_from: assessedOn, valid_to: null, source: 'person', details: { control: o.control } })),
  })
  enqueue({
    data: [{ id: 'as-1', assessed_on: assessedOn, basis: 'Aktieboken', conclusion: assessed.length > 0 ? 'owners_identified' : 'no_beneficial_owner', owners: assessed.map((o) => ({ party_id: o.id, control: o.control, votes_pct: o.votes_pct ?? null })), changed: false, created_at: `${madeOn}T12:00:00.000Z` }],
  })
}

beforeEach(() => {
  reset()
  classes = [CLASS_A]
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
    events = fourQuarters()
    enqueueConfirmed([{ id: 'anna', control: 'votes', votes_pct: 25 }, { id: 'bo', control: 'votes', votes_pct: 25 }])
    expect((await loadBeneficialOwnerView(ctx)).differs).toBe(false)
  })

  it('is due when one of those relatives has sold, though nobody holds more than a quarter before or after', async () => {
    events = [...fourQuarters(), entry(5, 'overlatelse', '2026-06-01', 'bo', 'cia', [21, 40])]
    enqueueConfirmed([{ id: 'anna', control: 'votes', votes_pct: 25 }, { id: 'bo', control: 'votes', votes_pct: 25 }])
    expect((await loadBeneficialOwnerView(ctx)).differs).toBe(true)
  })

  it('is due when the votes per share were lowered, so a person confirmed for their own shares has a quarter or less', async () => {
    // 20 A shares at ten votes were 71,43 % against 80 B shares at one; at one vote each they are 20 %.
    // The class holds only the votes of today; the change is a note in the aktiebok.
    classes = [CLASS_A, CLASS_B]
    events = [entry(1, 'bildande', '2020-01-10', null, 'anna', [1, 20]), { ...entry(2, 'bildande', '2020-01-10', null, 'holding', [21, 100]), share_class_id: 'class-b' }, votesNote(3, '2026-06-01')]
    enqueueConfirmed([{ id: 'anna', control: 'votes', votes_pct: 71.43 }])
    expect((await loadBeneficialOwnerView(ctx)).differs).toBe(true)
  })

  it('is due when the votes per share were changed, so the holding company is no longer the one with most votes', async () => {
    classes = [CLASS_A, CLASS_B]
    events = [
      entry(1, 'bildande', '2020-01-10', null, 'holding', [1, 20]),
      { ...entry(2, 'bildande', '2020-01-10', null, 'other', [21, 100]), share_class_id: 'class-b' },
      votesNote(3, '2026-06-01'),
    ]
    enqueueConfirmed([{ id: 'anna', control: 'indirect' }])
    expect((await loadBeneficialOwnerView(ctx)).differs).toBe(true)
  })

  it('is due when a relative buys a quarter, or a holding company with less than that sells', async () => {
    const five = ['anna', 'bo', 'cia', 'other', 'holding'].map((to, i) => entry(i + 1, 'bildande', '2020-01-10', null, to, [i * 20 + 1, (i + 1) * 20]))
    events = [...five, entry(6, 'overlatelse', '2026-06-01', 'other', 'dan', [61, 80])]
    enqueueConfirmed([{ id: 'anna', control: 'votes', votes_pct: 20 }, { id: 'bo', control: 'votes', votes_pct: 20 }])
    expect((await loadBeneficialOwnerView(ctx)).differs).toBe(true)

    reset()
    events = [...five, entry(6, 'overlatelse', '2026-06-01', 'holding', 'dan', [81, 100])]
    enqueueConfirmed([{ id: 'anna', control: 'indirect', votes_pct: 20 }])
    expect((await loadBeneficialOwnerView(ctx)).differs).toBe(true)
  })

  it('is not due for a note about anything but the votes', async () => {
    events.push({ ...votesNote(2, '2026-06-01'), note: 'Aktieslag A: hembudsförbehåll (4 kap. 27 § ABL) infört.' })
    enqueueConfirmed([{ id: 'anna', control: 'indirect' }])
    expect((await loadBeneficialOwnerView(ctx)).differs).toBe(false)
  })

  it('is due when the votes per share were changed between the day assessed and the day the assessment was made', async () => {
    events.push(votesNote(2, '2026-06-01'))
    enqueueConfirmed([{ id: 'anna', control: 'indirect' }], undefined, '2026-09-01')
    expect((await loadBeneficialOwnerView(ctx)).differs).toBe(true)
  })

  it('is due when one share less takes a person from just above a quarter to exactly a quarter', async () => {
    events = [entry(1, 'bildande', '2020-01-10', null, 'anna', [1, 25_001]), entry(2, 'bildande', '2020-01-10', null, 'holding', [25_002, 100_000]), entry(3, 'overlatelse', '2026-06-01', 'anna', 'holding', [25_001, 25_001])]
    enqueueConfirmed([{ id: 'anna', control: 'votes', votes_pct: 25 }])
    expect((await loadBeneficialOwnerView(ctx)).differs).toBe(true)
  })

  it('is due when a person in force is not in the latest assessment: ending the role did not go through', async () => {
    enqueueConfirmed([{ id: 'anna', control: 'indirect' }], [])
    expect((await loadBeneficialOwnerView(ctx)).differs).toBe(true)

    // The same for a person the aktiebok itself proposes.
    reset()
    events = [entry(1, 'bildande', '2020-01-10', null, 'anna', [1, 100])]
    enqueueConfirmed([{ id: 'anna', control: 'votes', votes_pct: 100 }], [])
    expect((await loadBeneficialOwnerView(ctx)).differs).toBe(true)
  })

  it('is due when a person the latest assessment names is no longer in force', async () => {
    enqueueConfirmed([{ id: 'anna', control: 'indirect' }], [{ id: 'anna', control: 'indirect' }, { id: 'bo', control: 'indirect' }])
    expect((await loadBeneficialOwnerView(ctx)).differs).toBe(true)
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
    enqueueConfirmed([{ id: 'anna', control: 'votes', votes_pct: 100 }])
    expect((await loadBeneficialOwnerView(ctx)).differs).toBe(true)
  })

  it('is due when a person with more than a quarter is not confirmed, whoever else is', async () => {
    events = [entry(1, 'bildande', '2020-01-10', null, 'holding', [1, 60]), entry(2, 'bildande', '2020-01-10', null, 'bo', [61, 100])]
    enqueueConfirmed([{ id: 'anna', control: 'indirect' }])
    expect((await loadBeneficialOwnerView(ctx)).differs).toBe(true)
  })

  it('is due when the company a person controls has bought or sold votes, though the person holds more than a quarter of their own as before', async () => {
    const held = [
      entry(1, 'bildande', '2020-01-10', null, 'anna', [1, 30]),
      entry(2, 'bildande', '2020-01-10', null, 'holding', [31, 70]),
      entry(3, 'bildande', '2020-01-10', null, 'bo', [71, 85]),
      entry(4, 'bildande', '2020-01-10', null, 'other', [86, 100]),
    ]
    const both = () => enqueueConfirmed([{ id: 'anna', control: 'votes' }], [{ id: 'anna', control: 'votes' }, { id: 'anna', control: 'indirect' }])
    events = held
    both()
    expect((await loadBeneficialOwnerView(ctx)).differs).toBe(false)

    reset()
    events = [...held, entry(5, 'overlatelse', '2026-06-01', 'bo', 'holding', [71, 85])]
    both()
    expect((await loadBeneficialOwnerView(ctx)).differs).toBe(true)

    reset()
    events = [...held, entry(5, 'overlatelse', '2026-06-01', 'holding', 'other', [31, 70])]
    both()
    expect((await loadBeneficialOwnerView(ctx)).differs).toBe(true)
  })

  it('says apart from that whether the votes have changed, because what was recorded about them is then out of date', async () => {
    const held = [entry(1, 'bildande', '2020-01-10', null, 'anna', [1, 60]), entry(2, 'bildande', '2020-01-10', null, 'bo', [61, 100])]
    // Both still have more than a quarter of their own, 65 and 35 %.
    events = [...held, entry(3, 'overlatelse', '2026-06-01', 'bo', 'anna', [61, 65])]
    enqueueConfirmed([{ id: 'anna', control: 'votes' }, { id: 'bo', control: 'votes' }])
    expect(await loadBeneficialOwnerView(ctx)).toMatchObject({ differs: false, votes_changed: true })

    // A role ended by hand: a new assessment is due, the votes are as they were.
    reset()
    events = held
    enqueueConfirmed([{ id: 'anna', control: 'votes' }], [{ id: 'anna', control: 'votes' }, { id: 'bo', control: 'votes' }])
    expect(await loadBeneficialOwnerView(ctx)).toMatchObject({ differs: true, votes_changed: false })
  })

  it('is not due for a person an assessment replaced the day they were added: their role ends that same day', async () => {
    // The role cannot end before it began, so its last day is today; the newer assessment of today names somebody else.
    enqueue({
      data: [
        { id: 'role-anna', party_id: 'anna', role: 'verklig_huvudman', valid_from: '2026-10-29', valid_to: '2026-10-29', source: 'person', details: { control: 'indirect', ended_by_assessment_id: 'as-2' } },
        { id: 'role-bo', party_id: 'bo', role: 'verklig_huvudman', valid_from: '2026-10-29', valid_to: null, source: 'person', details: { control: 'indirect' } },
      ],
    })
    const made = (id: string, owner: string, time: string) => ({ id, assessed_on: '2026-10-29', basis: 'Aktieboken', conclusion: 'owners_identified', owners: [{ party_id: owner, control: 'indirect' }], changed: false, created_at: `2026-10-29T${time}:00.000Z` })
    enqueue({ data: [made('as-2', 'bo', '12:05'), made('as-1', 'anna', '12:00')] })
    const view = await loadBeneficialOwnerView(ctx)
    expect(view.confirmed.map((c) => c.party_id)).toEqual(['bo'])
    expect(view.differs).toBe(false)
  })

  it('has somebody replaced the day after in force on the one day they were', async () => {
    enqueue({ data: [{ id: 'role-anna', party_id: 'anna', role: 'verklig_huvudman', valid_from: '2026-10-28', valid_to: '2026-10-28', source: 'person', details: { ended_by_assessment_id: 'as-2' } }] })
    const made = (id: string, owner: string, day: string) => ({ id, assessed_on: day, basis: 'Aktieboken', conclusion: 'owners_identified', owners: [{ party_id: owner, control: 'indirect' }], changed: false, created_at: `${day}T12:00:00.000Z` })
    enqueue({ data: [made('as-2', 'bo', '2026-10-29'), made('as-1', 'anna', '2026-10-28')] })
    const view = await loadBeneficialOwnerView(ctx, '2026-10-28')
    expect(view.confirmed.map((c) => c.party_id)).toEqual(['anna'])
    expect(view.differs).toBe(false)
  })

  it('is due while nothing has been assessed', async () => {
    enqueue({ data: [] })
    enqueue({ data: [] })
    expect((await loadBeneficialOwnerView(ctx)).differs).toBe(true)
  })
})

describe('loadBeneficialOwnerView: why each confirmed person is a verklig huvudman', () => {
  const role = { id: 'role-anna', party_id: 'anna', role: 'verklig_huvudman', valid_from: '2026-03-01', valid_to: null, source: 'person', details: { control: 'indirect', extent: 'Genom Ek Holding AB, som har 100 %.' } }
  const assessment = (owners: unknown[]) => ({ id: 'as-2', assessed_on: '2026-09-01', basis: 'Aktieboken', conclusion: 'owners_identified', owners, changed: false, created_at: '2026-09-01T12:00:00.000Z' })

  it('reads it from the latest assessment, not from the one that began the role', async () => {
    enqueue({ data: [role] })
    enqueue({ data: [assessment([{ party_id: 'anna', control: 'votes', extent: 'Eget ägande.' }, { party_id: 'anna', control: 'indirect', extent: 'Genom Ek Holding AB, som har 60 %.' }])] })
    const [anna] = (await loadBeneficialOwnerView(ctx)).confirmed
    expect(anna!.grounds).toEqual([{ control: 'votes', extent: 'Eget ägande.' }, { control: 'indirect', extent: 'Genom Ek Holding AB, som har 60 %.' }])
    expect(anna!.extent).toBe('Eget ägande. Genom Ek Holding AB, som har 60 %.')
  })

  it('reads an earlier day from the assessment of then', async () => {
    const earlier = { ...assessment([{ party_id: 'anna', control: 'indirect', extent: 'Genom Ek Holding AB, som har 100 %.' }]), id: 'as-1', assessed_on: '2026-03-01', created_at: '2026-03-01T12:00:00.000Z' }
    enqueue({ data: [role] })
    enqueue({ data: [assessment([{ party_id: 'anna', control: 'indirect', extent: 'Genom Ek Holding AB, som har 60 %.' }]), earlier] })
    const [anna] = (await loadBeneficialOwnerView(ctx, '2026-05-01')).confirmed
    expect(anna!.grounds).toEqual([{ control: 'indirect', extent: 'Genom Ek Holding AB, som har 100 %.' }])
  })

  it('answers the number of the newest entry it was read from', async () => {
    enqueue({ data: [] })
    enqueue({ data: [] })
    expect((await loadBeneficialOwnerView(ctx)).last_event_number).toBe(1)
  })

  it('still answers the words of the role when the latest assessment gives none', async () => {
    enqueue({ data: [role] })
    enqueue({ data: [assessment([{ party_id: 'anna', control: 'other', extent: null }])] })
    const [anna] = (await loadBeneficialOwnerView(ctx)).confirmed
    expect(anna).toMatchObject({ extent: 'Genom Ek Holding AB, som har 100 %.', grounds: [{ control: 'other', extent: null }] })
  })
})
