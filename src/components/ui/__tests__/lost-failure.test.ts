import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { renderHook } from '@/tests/render-hook'

const toast = vi.hoisted(() => vi.fn())
vi.mock('@/components/ui/use-toast', () => ({ toast }))

import { useDestructiveConfirm } from '../destructive-confirm-dialog'
import { useDialogFailure } from '../dialog'
import { useHeaderFailure, useRowFailure } from '../row-failure'

const REASON = 'Kunde inte registrera betalningen: Perioden är låst.'

/** Lets the time go while the page draws these reasons in its red lines. */
function pass(ms: number, ...reasons: (string | null)[]) {
  const lines = reasons.filter(Boolean).map((textContent) => ({ textContent, getClientRects: () => [{}] }))
  vi.spyOn(document, 'querySelectorAll').mockImplementation(((selector: string) => (selector === '[role="alert"]' ? lines : [])) as never)
  vi.advanceTimersByTime(ms)
}
const saidOnce = () => expect(toast).toHaveBeenCalledExactlyOnceWith({ title: REASON, variant: 'destructive' })

beforeEach(() => {
  toast.mockClear()
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('useDialogFailure', () => {
  const openDialog = () => renderHook((open: boolean) => useDialogFailure(open), true)

  it('holds the reason for the footer, and says it nowhere else while it stands there', async () => {
    const dialog = await openDialog()
    await dialog.act(() => dialog.current[1](REASON))
    expect(dialog.current[0]).toBe(REASON)
    pass(60_000, dialog.current[0])
    expect(toast).not.toHaveBeenCalled()
  })

  it('says a refusal that comes after the dialog was closed, once', async () => {
    const dialog = await openDialog()
    const fail = dialog.current[1]
    await dialog.render(false)
    await dialog.act(() => fail(REASON))
    pass(60_000, dialog.current[0])
    saidOnce()
    await dialog.render(true)
    expect(dialog.current[0]).toBeNull()
  })

  it('says a refusal that comes after a dialog mounted per opening has gone', async () => {
    const dialog = await renderHook(() => useDialogFailure(), undefined)
    const fail = dialog.current[1]
    await dialog.unmount()
    await dialog.act(() => fail(REASON))
    pass(60_000)
    saidOnce()
  })

  it('never draws what an earlier opening asked for in the next one, which may be about another row', async () => {
    const dialog = await openDialog()
    const failFirst = dialog.current[1]
    await dialog.render(false)
    await dialog.render(true)
    await dialog.act(() => dialog.current[1]('Den här radens eget fel'))
    await dialog.act(() => failFirst(REASON))
    expect(dialog.current[0]).toBe('Den här radens eget fel')
    pass(60_000, dialog.current[0])
    saidOnce()
  })

  it('says a reason that went with its place before it could be read, not one that has been read', async () => {
    for (const [stood, said] of [[500, 1], [5000, 0]]) {
      toast.mockClear()
      const dialog = await openDialog()
      await dialog.act(() => dialog.current[1](REASON))
      pass(stood, dialog.current[0])
      await dialog.unmount()
      pass(60_000)
      expect(toast).toHaveBeenCalledTimes(said)
    }
  })

  it('says a reason whose line is on the page but folded away', async () => {
    const dialog = await openDialog()
    await dialog.act(() => dialog.current[1](REASON))
    vi.spyOn(document, 'querySelectorAll').mockReturnValue([{ textContent: REASON, getClientRects: () => [] }] as never)
    vi.advanceTimersByTime(60_000)
    saidOnce()
  })

  it('says nothing of a reason that was cleared because the primary was pressed again', async () => {
    const dialog = await openDialog()
    await dialog.act(() => dialog.current[1](REASON))
    await dialog.act(() => dialog.current[1](null))
    expect(dialog.current[0]).toBeNull()
    pass(60_000)
    expect(toast).not.toHaveBeenCalled()
  })
})

describe('useRowFailure', () => {
  const list = () => renderHook(() => useRowFailure(), undefined)

  it('holds a reason for each row that was refused', async () => {
    const page = await list()
    await page.act(() => page.current.fail('a', REASON))
    await page.act(() => page.current.fail('b', 'Fakturan är redan betald.'))
    expect(['a', 'b', 'c'].map(page.current.failureFor)).toEqual([REASON, 'Fakturan är redan betald.', null])
    await page.act(() => page.current.clear())
    expect(['a', 'b'].map(page.current.failureFor)).toEqual([null, null])
  })

  it('says the reason of a row that went when the list was read again', async () => {
    const page = await list()
    await page.act(() => page.current.fail('a', REASON))
    pass(750, REASON)
    pass(60_000)
    saidOnce()
  })

  it('waits while the list shows its skeleton between two reads', async () => {
    const page = await list()
    await page.act(() => page.current.fail('a', REASON))
    pass(250, REASON)
    pass(750)
    pass(60_000, REASON)
    expect(toast).not.toHaveBeenCalled()
  })

  it('says nothing of a reason the next action cleared', async () => {
    const page = await list()
    await page.act(() => page.current.fail('a', REASON))
    await page.act(() => page.current.clear())
    pass(60_000)
    expect(toast).not.toHaveBeenCalled()
  })
})

it('useHeaderFailure says a refusal that comes after the page was left', async () => {
  const page = await renderHook(() => useHeaderFailure(), undefined)
  const { fail } = page.current
  await page.unmount()
  await page.act(() => fail(REASON))
  pass(60_000)
  saidOnce()
})

it('useDestructiveConfirm says why its action was refused when the page was left meanwhile', async () => {
  let refuse!: (reason: string) => void
  const page = await renderHook(() => useDestructiveConfirm(), undefined)
  const action = () => new Promise<string>((resolve) => (refuse = resolve))
  await page.act(() => void page.current.confirm({ title: 'Ta bort', description: '' }, action))
  await page.act(() => void page.current.dialogProps.onConfirm())
  await page.unmount()
  await page.act(() => refuse(REASON))
  pass(60_000)
  saidOnce()
})
