import { describe, expect, it } from 'vitest'
import { OwnWrites, ReportReadOrder, writesNotIn, type OwnWrite } from '../read-order'

describe('ReportReadOrder', () => {
  it('drops a read that comes back after a read started later is shown', () => {
    const reads = new ReportReadOrder()
    // A text save's read-back starts, then the K3 editor saves and refreshes.
    const textRead = reads.start()
    const k3Read = reads.start()
    expect(reads.arrived(k3Read)).toBe(true)
    // The text save's read holds the K3 answer from before the K3 save: it is not shown.
    expect(reads.arrived(textRead)).toBe(false)
    expect(reads.stale).toBe(false)
  })

  it('shows reads that come back in the order they started', () => {
    const reads = new ReportReadOrder()
    const first = reads.start()
    const second = reads.start()
    expect(reads.arrived(first)).toBe(true)
    expect(reads.arrived(second)).toBe(true)
  })

  it('is stale after a failed read until a read started after it comes back', () => {
    const reads = new ReportReadOrder()
    expect(reads.arrived(reads.start())).toBe(true)
    const failed = reads.start()
    reads.fail(failed)
    expect(reads.stale).toBe(true)

    // A read started after the failed one is still on its way: the page is not fresh yet.
    const later = reads.start()
    expect(reads.stale).toBe(true)
    expect(reads.arrived(later)).toBe(true)
    expect(reads.stale).toBe(false)
  })

  it('is not stale when a read fails after a read started later is shown', () => {
    const reads = new ReportReadOrder()
    const earlier = reads.start()
    const later = reads.start()
    expect(reads.arrived(later)).toBe(true)
    reads.fail(earlier)
    expect(reads.stale).toBe(false)
  })

  it('stays stale when only a read started before the failed one comes back', () => {
    const reads = new ReportReadOrder()
    const earlier = reads.start()
    const failed = reads.start()
    reads.fail(failed)
    expect(reads.arrived(earlier)).toBe(true)
    expect(reads.stale).toBe(true)
  })

  it('numbers the newest read started so far', () => {
    const reads = new ReportReadOrder()
    expect(reads.latest).toBe(0)
    const first = reads.start()
    expect(reads.latest).toBe(first)
    const second = reads.start()
    expect(reads.latest).toBe(second)
  })
})

describe('writesNotIn', () => {
  type State = { approved: string[] }
  const approve = (periodId: string, after: number, step: string): OwnWrite<State> => ({
    periodId,
    after,
    apply: (state) => ({ approved: [...state.approved, step] }),
  })

  it('lays an approval over a read that started before its answer came back (#4705)', () => {
    const reads = new ReportReadOrder()
    // A focus reload is on its way when Godkänn is clicked; the approval's answer comes back first.
    const focusRead = reads.start()
    const write = approve('p1', reads.latest, 'company')
    const kept = writesNotIn([write], focusRead, 'p1')
    expect(kept).toEqual([write])
    expect(kept.reduce((state, own) => own.apply(state), { approved: [] } as State)).toEqual({ approved: ['company'] })
  })

  it('drops a write once a read started after its answer is shown', () => {
    const reads = new ReportReadOrder()
    reads.start()
    const write = approve('p1', reads.latest, 'company')
    const later = reads.start()
    expect(writesNotIn([write], later, 'p1')).toEqual([])
  })

  it('drops a write of another year', () => {
    const reads = new ReportReadOrder()
    const read = reads.start()
    expect(writesNotIn([approve('p1', reads.latest, 'company')], read, 'p2')).toEqual([])
  })

  it('OwnWrites lays a kept approval over an older read and lets it go once a newer read is in', () => {
    const reads = new ReportReadOrder()
    const own = new OwnWrites<State>()
    const focusRead = reads.start()
    own.keep(approve('p1', reads.latest, 'company'))
    expect(own.layOver({ approved: [] }, focusRead, 'p1')).toEqual({ approved: ['company'] })
    const later = reads.start()
    expect(own.layOver({ approved: ['company'] }, later, 'p1')).toEqual({ approved: ['company'] })
    // Let go: a read older than the write coming back after this one is not shown (ReportReadOrder), so nothing is laid over again.
    expect(own.layOver({ approved: [] }, focusRead, 'p1')).toEqual({ approved: [] })
  })
})

