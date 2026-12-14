import { describe, expect, it, vi } from 'vitest'
import { enqueueFlowSave, flowSaves, NO_FLOW_SAVES, sendFlowSave, subscribeFlowSaves, type FlowSaves } from '../save-queue'

function deferred<T = void>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

/** Let every promise callback that can run now, run. */
const settle = () => new Promise<void>((done) => setTimeout(done, 0))

describe('enqueueFlowSave', () => {
  it('sends a save only once every earlier save to the route for the year is in, whichever step queued it', async () => {
    const order: string[] = []
    const earlierLands = deferred<string>()
    // The step before it was left, and the same step opened again: two callers that share nothing.
    const earlier = enqueueFlowSave('p1', 'narrative', () => {
      order.push('earlier sent')
      return earlierLands.promise
    })
    const later = enqueueFlowSave('p1', 'narrative', async () => {
      order.push('later sent')
      return 'later'
    })
    await settle()
    expect(order).toEqual(['earlier sent'])

    earlierLands.resolve('earlier')
    await expect(earlier).resolves.toBe('earlier')
    await expect(later).resolves.toBe('later')
    expect(order).toEqual(['earlier sent', 'later sent'])
  })

  it('sends the next save when one fails, and answers the failure to whoever queued it', async () => {
    const failing = enqueueFlowSave('p1', 'compliance', () => Promise.reject(new Error('refused')))
    const next = enqueueFlowSave('p1', 'compliance', async () => 'saved')
    await expect(failing).rejects.toThrow('refused')
    await expect(next).resolves.toBe('saved')
  })

  it('does not hold up a save to the other route or for another year', async () => {
    const held = deferred()
    const blocking = enqueueFlowSave('p1', 'narrative', () => held.promise)
    const order: string[] = []
    await Promise.all([
      enqueueFlowSave('p1', 'compliance', async () => {
        order.push('p1 compliance')
      }),
      enqueueFlowSave('p2', 'narrative', async () => {
        order.push('p2 narrative')
      }),
    ])
    expect(order).toEqual(['p1 compliance', 'p2 narrative'])
    held.resolve()
    await blocking
  })
})

describe('sendFlowSave', () => {
  it('shows what was sent until the report is read once after the year’s last save', async () => {
    const complianceLands = deferred<boolean>()
    const narrativeLands = deferred<boolean>()
    const readBack = vi.fn(async () => {})
    const seen: FlowSaves[] = []
    const unsubscribe = subscribeFlowSaves(() => seen.push(flowSaves('p1')))

    const prudence = sendFlowSave('p1', 'compliance', { dividend_prudence_confirmed: true }, {
      save: () => complianceLands.promise,
      readBack,
    })
    const dividend = sendFlowSave('p1', 'narrative', { proposed_dividend: 150000 }, {
      save: () => narrativeLands.promise,
      readBack,
    })
    expect(flowSaves('p1')).toEqual({
      saving: true,
      sent: { compliance: { dividend_prudence_confirmed: true }, narrative: { proposed_dividend: 150000 } },
    })
    expect(flowSaves('p2')).toBe(NO_FLOW_SAVES)

    complianceLands.resolve(true)
    await expect(prudence).resolves.toBe(true)
    expect(readBack).not.toHaveBeenCalled()
    expect(flowSaves('p1').saving).toBe(true)

    // A refused save is read back too: the read shows the stored value again.
    narrativeLands.resolve(false)
    await expect(dividend).resolves.toBe(false)
    expect(readBack).toHaveBeenCalledTimes(1)
    expect(flowSaves('p1')).toBe(NO_FLOW_SAVES)
    expect(seen.at(-1)).toBe(NO_FLOW_SAVES)
    unsubscribe()
  })

  it('never reads twice at once: a save that lands during a read is read again after it', async () => {
    const firstRead = deferred()
    const secondRead = deferred()
    const readBack = vi.fn().mockReturnValueOnce(firstRead.promise).mockReturnValueOnce(secondRead.promise)
    let firstAnswered = false

    const first = sendFlowSave('p1', 'narrative', { proposed_dividend: 1 }, { save: async () => true, readBack })
    void first.then(() => {
      firstAnswered = true
    })
    await settle()
    expect(readBack).toHaveBeenCalledTimes(1)
    expect(firstAnswered).toBe(false)

    const second = sendFlowSave('p1', 'compliance', { dividend_prudence_confirmed: true }, {
      save: async () => true,
      readBack,
    })
    await settle()
    expect(readBack).toHaveBeenCalledTimes(1)

    firstRead.resolve()
    await first
    await settle()
    // The first read may have been taken before the second save landed, so what was sent stays shown.
    expect(readBack).toHaveBeenCalledTimes(2)
    expect(flowSaves('p1')).toEqual({
      saving: true,
      sent: { compliance: { dividend_prudence_confirmed: true }, narrative: { proposed_dividend: 1 } },
    })

    secondRead.resolve()
    await second
    expect(flowSaves('p1')).toBe(NO_FLOW_SAVES)
  })

  it('keeps a save sent during a read shown until the read after it is in', async () => {
    const firstRead = deferred()
    const laterLands = deferred<boolean>()
    const readBack = vi.fn().mockReturnValueOnce(firstRead.promise).mockResolvedValueOnce(undefined)

    const first = sendFlowSave('p1', 'narrative', { proposed_dividend: 1 }, { save: async () => true, readBack })
    await settle()
    const later = sendFlowSave('p1', 'narrative', { proposed_dividend: 2 }, { save: () => laterLands.promise, readBack })

    firstRead.resolve()
    await first
    expect(flowSaves('p1')).toEqual({ saving: true, sent: { compliance: {}, narrative: { proposed_dividend: 2 } } })

    laterLands.resolve(true)
    await later
    expect(readBack).toHaveBeenCalledTimes(2)
    expect(flowSaves('p1')).toBe(NO_FLOW_SAVES)
  })
})

describe('sendFlowSave: comparison figures', () => {
  it('shows every post a save sent until the read, not only the last save’s', async () => {
    const readBack = vi.fn(async () => {})
    const first = sendFlowSave('p-cf', 'narrative', { comparison_figures: { Nettoomsattning: 200 } }, { save: async () => true, readBack })
    const second = sendFlowSave('p-cf', 'narrative', { comparison_figures: { Aktiekapital: 300 } }, {
      save: async () => true,
      readBack,
    })
    expect(flowSaves('p-cf').sent.narrative.comparison_figures).toEqual({ Nettoomsattning: 200, Aktiekapital: 300 })
    // A later value of a post replaces the earlier one; removal is sent as null.
    const third = sendFlowSave('p-cf', 'narrative', { comparison_figures: { Nettoomsattning: null } }, { save: async () => true, readBack })
    expect(flowSaves('p-cf').sent.narrative.comparison_figures).toEqual({ Nettoomsattning: null, Aktiekapital: 300 })
    await Promise.all([first, second, third])
    expect(flowSaves('p-cf')).toBe(NO_FLOW_SAVES)
  })
})
