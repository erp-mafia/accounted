import { afterEach, describe, expect, it, vi } from 'vitest'
import { Children, isValidElement, type ReactElement, type ReactNode } from 'react'
import { fetchPlan, includeAllState, setIncludeAll, settleLookup, startPlacing, stopPlacing, TargetCell, typeManualRef } from '../UnderlagImportWizard'

vi.mock('next-intl', () => ({ useTranslations: () => (key: string) => key }))

const candidate = (id: string, period_locked = false) => ({
  journal_entry_id: id,
  voucher_label: id,
  source_voucher_label: id,
  entry_date: '2024-07-07',
  description: null,
  period_locked,
})

// A name that starts with a bare number can find nothing but wrong verifikat.
// The person names another one, and the wrong one must not slip through.
describe('underlag review: naming another verifikat than the filename found', () => {
  const byName = { candidates: [candidate('A7')], status: 'needs_confirmation' as const }
  const found = { id: 'row', ...byName, found: byName, manual: false, targetId: 'A7' as string | null, selected: true }

  it('lets go of the found verifikat at once, also for "tick every row"', () => {
    const placing = { ...found, ...startPlacing() }
    expect(placing.targetId).toBeNull()
    expect(setIncludeAll([placing], true)[0].selected).toBe(false)
    expect(includeAllState([placing])).toBe('none')
  })

  it('goes back to the found verifikat, unticked, when the field is cancelled', () => {
    expect({ ...found, ...startPlacing(), ...stopPlacing(found) }).toMatchObject({
      placing: false,
      targetId: 'A7',
      selected: false,
    })
  })

  it('goes back to what the filename found, not to a verifikat placed by hand before', () => {
    const placed = { ...found, candidates: [candidate('D1')], targetId: 'D1', manual: true }
    const back = { ...placed, ...startPlacing(), ...stopPlacing(placed) }
    expect(back).toMatchObject({ ...byName, targetId: 'A7', manual: false, selected: false })

    const unread = { candidates: [], status: 'unparsed' as const }
    expect(stopPlacing({ found: unread })).toMatchObject({ ...unread, targetId: null, manual: false })
    // Its field stays on the page, so a reference left in it would be looked up.
    expect({ ...typeManualRef('D12'), ...stopPlacing({ found: unread }) }.manualRef).toBe('')
  })

  it('takes the answer of the lookup the row waits for, and no answer the person has moved on from', () => {
    const waiting = { ...found, ...startPlacing(), manualRef: 'D1', lookup: 1 as number | null }
    const answer = { targetId: 'D1', selected: true, manual: true, placing: false }
    expect(settleLookup(waiting, 1, answer)).toMatchObject({ ...answer, lookup: null })

    // Typed on, cancelled the field, opened it again, or asked for another reference.
    for (const since of [typeManualRef('D12'), stopPlacing(waiting), startPlacing(), { lookup: 2 }]) {
      const row = { ...waiting, ...since }
      expect(settleLookup(row, 1, answer)).toBe(row)
    }
  })

  it('proposes nothing when several were found, or the only one is in a locked year', () => {
    const back = (...candidates: ReturnType<typeof candidate>[]) =>
      stopPlacing({ found: { candidates, status: 'ambiguous' } }).targetId
    expect(back(candidate('A7'), candidate('B7'))).toBeNull()
    expect(back(candidate('A7', true))).toBeNull()
  })
})

// The answer to a typed reference can come after the person has moved on, so a
// refusal is handed back for the row to take or leave, never shown by the call.
describe('underlag review: a lookup that was refused', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('hands the refusal back, and the row takes it only while it waits for that lookup', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ error: { code: 'INTERNAL_ERROR' } }, { status: 500 })))
    const answer = await fetchPlan(['D1'], 'period-1')
    if (!('failure' in answer)) throw new Error('a 500 was read as a plan')
    expect(answer.failure).not.toBe('')

    const row = { lookup: 1 as number | null, refFailure: null as string | null }
    expect(settleLookup(row, 1, { refFailure: answer.failure }).refFailure).toBe(answer.failure)
    expect(settleLookup({ ...row, lookup: 2 }, 1, { refFailure: answer.failure }).refFailure).toBeNull()
  })
})

// Leaving the field starts the lookup, and its answer ticks the verifikat. The
// way to Cancel must not count as leaving, or Cancel attaches what it cancels.
describe('underlag review: cancelling the field with a reference typed in it', () => {
  type Props = Record<string, unknown> & { children?: ReactNode }
  const elements = (node: ReactNode): ReactElement<Props>[] =>
    Children.toArray(node).flatMap((child) =>
      isValidElement<Props>(child) ? [child, ...elements(child.props.children)] : [],
    )

  afterEach(() => vi.unstubAllGlobals())

  function openField(running = false) {
    const onManualRefSubmit = vi.fn()
    const onPlaceCancel = vi.fn()
    const byName = { candidates: [candidate('A7')], status: 'needs_confirmation' as const }
    const all = elements(
      TargetCell({
        row: {
          id: 'row', index: 0, file_name: '7_12345678_faktura.pdf', parsed_ref: null, journal_entry_id: 'A7',
          can_place_by_hand: true, manual: false, ...byName, found: byName, ...startPlacing(), manualRef: 'D1',
        } as unknown as Parameters<typeof TargetCell>[0]['row'],
        running,
        onPick: vi.fn(),
        onPlace: vi.fn(),
        onPlaceCancel,
        onManualRefChange: vi.fn(),
        onManualRefSubmit,
        t: ((key: string) => key) as unknown as Parameters<typeof TargetCell>[0]['t'],
      }),
    )
    const field = all.find((element) => typeof element.props.onBlur === 'function')!
    const cancel = all.find((element) => element.props.onClick === onPlaceCancel)!
    const input = {}
    // The page's focus: gone from the field when the person goes on, still there when they switch window.
    const blurTo = (inside: boolean, activeElement: unknown = null) => {
      vi.stubGlobal('document', { activeElement })
      ;(field.props.onBlur as (e: unknown) => void)({
        target: input, currentTarget: { contains: () => inside }, relatedTarget: null,
      })
    }
    return { all, blurTo, input, cancel, onManualRefSubmit }
  }

  it('looks nothing up on the way from the field to Cancel, by key or by press', () => {
    const { blurTo, cancel, onManualRefSubmit } = openField()
    blurTo(true)
    expect(onManualRefSubmit).not.toHaveBeenCalled()

    // A press takes no focus from the field, so it is no blur at all.
    const preventDefault = vi.fn()
    ;(cancel.props.onMouseDown as (e: unknown) => void)({ preventDefault })
    expect(preventDefault).toHaveBeenCalled()
  })

  it('looks the reference up when the person goes on to something else', () => {
    const { blurTo, onManualRefSubmit } = openField()
    blurTo(false)
    expect(onManualRefSubmit).toHaveBeenCalledOnce()
  })

  it('looks nothing up when the person switches window with half a number typed', () => {
    const { blurTo, input, onManualRefSubmit } = openField()
    blurTo(false, input)
    expect(onManualRefSubmit).not.toHaveBeenCalled()
  })

  it('takes no reference while the files are being attached: the run would leave that file out', () => {
    const field = (running: boolean) =>
      openField(running).all.find((element) => element.props['aria-label'] === 'underlag_manual_label')!
    expect(field(true).props.disabled).toBe(true)
    expect(field(false).props.disabled).toBe(false)
  })
})
