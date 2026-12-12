import { describe, expect, it } from 'vitest'
import { queueAccountRename } from '../rename-queue'

const deferred = () => {
  let resolve!: () => void
  let reject!: (e: Error) => void
  const promise = new Promise<void>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}
const tick = () => new Promise((r) => setTimeout(r, 0))

describe('queueAccountRename', () => {
  it('sends a later rename of the same account only after the earlier one settles', async () => {
    const order: string[] = []
    const first = deferred()
    const a = queueAccountRename('acc-1', async () => { order.push('First sent'); await first.promise; order.push('First stored') })
    const b = queueAccountRename('acc-1', async () => { order.push('Second sent') })
    await tick()
    expect(order).toEqual(['First sent'])
    first.resolve()
    await Promise.all([a, b])
    expect(order).toEqual(['First sent', 'First stored', 'Second sent'])
  })

  it('still sends the later rename when the earlier one fails', async () => {
    const first = deferred()
    const a = queueAccountRename('acc-2', () => first.promise)
    let sent = false
    const b = queueAccountRename('acc-2', async () => { sent = true })
    first.reject(new Error('network'))
    await expect(a).rejects.toThrow('network')
    await b
    expect(sent).toBe(true)
  })

  it('does not hold back renames of other accounts', async () => {
    const first = deferred()
    void queueAccountRename('acc-3', () => first.promise)
    let sent = false
    await queueAccountRename('acc-4', async () => { sent = true })
    expect(sent).toBe(true)
    first.resolve()
  })
})
