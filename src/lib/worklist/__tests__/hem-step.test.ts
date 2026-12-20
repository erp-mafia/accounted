import { describe, expect, it } from 'vitest'
import { CONNECT_AI_MIN_ROWS, pickHemStep, type HemStepInput } from '../hem-step'

const NOW = new Date('2026-12-19T10:00:00Z')
const base: HemStepInput = {
  urgent: 0,
  proposals: 0,
  bankRows: 0,
  preparedRows: 0,
  client: 'claude',
  agentConnected: true,
  preparation: { lastPreparedAt: null, regular: false },
  weeklyAnsweredAt: null,
  now: NOW,
  canWrite: true,
  incomplete: false,
  setupOpen: false,
  notStarted: false,
}
const pick = (over: Partial<HemStepInput>) => pickHemStep({ ...base, ...over })

describe('pickHemStep: one next step, in the order the work runs', () => {
  it('leaves Hem alone while something is urgent, whatever else waits', () => {
    expect(pick({ urgent: 1, proposals: 12, bankRows: 9 })).toBeNull()
  })

  it('asks a read-only member for nothing', () => {
    expect(pick({ canWrite: false, proposals: 12, bankRows: 9 })).toBeNull()
  })

  it('picks nothing from counts that could not all be read: an urgent thing may be among them', () => {
    expect(pick({ incomplete: true, proposals: 12, bankRows: 9 })).toBeNull()
    expect(pick({ incomplete: true, client: null, agentConnected: false, bankRows: 9 })).toBeNull()
  })

  it('lets a company with nothing booked approve and prepare, its first rows included', () => {
    const fresh = { notStarted: true, setupOpen: true }
    expect(pick({ ...fresh, proposals: 12 })).toEqual({ kind: 'approve', proposals: 12 })
    expect(pick({ ...fresh, bankRows: 12 })).toMatchObject({ kind: 'prepare', rows: 12 })
    expect(pick({ ...fresh, preparation: { lastPreparedAt: '2026-12-10T08:00:00Z', regular: false } })).toBeNull()
  })

  it('leaves connecting an AI to Kom igång while that is open', () => {
    expect(pick({ setupOpen: true, client: null, agentConnected: false, bankRows: 30 })).toBeNull()
  })

  it('approves what is prepared before anything new is prepared', () => {
    expect(pick({ proposals: 12, bankRows: 17, preparedRows: 11 })).toEqual({ kind: 'approve', proposals: 12 })
  })

  it('lets the connected AI prepare the rows, and offers Claude users the weekly run', () => {
    expect(pick({ bankRows: 14 })).toEqual({ kind: 'prepare', client: 'claude', rows: 14, weekly: true })
  })

  it('offers no weekly run where the client cannot schedule one, or already works regularly', () => {
    expect(pick({ bankRows: 14, client: 'chatgpt' })).toEqual({ kind: 'prepare', client: 'chatgpt', rows: 14, weekly: false })
    expect(pick({ bankRows: 14, preparation: { lastPreparedAt: '2026-12-15T08:00:00Z', regular: true } })).toEqual({
      kind: 'prepare', client: 'claude', rows: 14, weekly: false,
    })
  })

  it('does not send the AI back to the rows it has just been through', () => {
    expect(pick({ bankRows: 4, preparation: { lastPreparedAt: '2026-12-19T06:00:00Z', regular: false } })).toBeNull()
    expect(pick({ bankRows: 4, preparation: { lastPreparedAt: '2026-12-17T06:00:00Z', regular: false } })).toMatchObject({ kind: 'prepare', rows: 4 })
  })

  it('offers to connect an AI only when there is enough to prepare', () => {
    const none = { client: null, agentConnected: false }
    expect(pick({ ...none, bankRows: CONNECT_AI_MIN_ROWS })).toEqual({ kind: 'connect_ai', rows: CONNECT_AI_MIN_ROWS })
    expect(pick({ ...none, bankRows: CONNECT_AI_MIN_ROWS - 1 })).toBeNull()
  })

  it('offers no connection to someone whose agent has no chat we can open', () => {
    expect(pick({ client: null, agentConnected: true, bankRows: 30 })).toBeNull()
  })

  it('suggests the weekly run when all is handled and the AI only runs now and then', () => {
    expect(pick({ preparation: { lastPreparedAt: '2026-12-10T08:00:00Z', regular: false } })).toEqual({ kind: 'weekly', client: 'claude' })
    expect(pick({ preparation: { lastPreparedAt: '2026-12-10T08:00:00Z', regular: true } })).toBeNull()
    expect(pick({})).toBeNull()
  })

  it('does not repeat the weekly offer once it is answered, until the answer is old', () => {
    const preparation = { lastPreparedAt: '2026-12-10T08:00:00Z', regular: false }
    expect(pick({ preparation, weeklyAnsweredAt: '2026-12-12T08:00:00Z' })).toBeNull()
    expect(pick({ bankRows: 3, preparation, weeklyAnsweredAt: '2026-12-12T08:00:00Z' })).toMatchObject({ kind: 'prepare', weekly: false })
    expect(pick({ preparation, weeklyAnsweredAt: '2026-10-01T08:00:00Z' })).toEqual({ kind: 'weekly', client: 'claude' })
  })
})
