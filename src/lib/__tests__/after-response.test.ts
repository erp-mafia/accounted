import { beforeEach, describe, expect, it, vi } from 'vitest'

// next/server after(): inside a request it takes the promise; outside one it throws, as Next's does.
const scope = vi.hoisted(() => ({ inRequest: false, kept: [] as unknown[] }))
vi.mock('next/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/server')>()),
  after: (task: unknown) => {
    if (!scope.inRequest) throw new Error('`after` was called outside a request scope.')
    scope.kept.push(task)
  },
}))

import { afterResponse, afterResponseSettled } from '../after-response'

/** A task that runs until released, recording when it starts and ends. */
function gate(name: string, log: string[]) {
  let release!: () => void
  const held = new Promise<void>((resolve) => (release = resolve))
  return {
    task: async () => {
      log.push(`${name} start`)
      await held
      log.push(`${name} end`)
    },
    release: () => release(),
  }
}

beforeEach(() => {
  scope.inRequest = false
  scope.kept.length = 0
})

describe('afterResponse', () => {
  it('is awaited where there is no request, as the work was before', async () => {
    const log: string[] = []
    const one = gate('one', log)
    let answered = false
    const waiting = afterResponse('k-outside', 'test', one.task).then(() => (answered = true))
    await Promise.resolve()
    expect(answered).toBe(false)
    one.release()
    await waiting
    expect(log).toEqual(['one start', 'one end'])
  })

  it('answers at once inside a request, keeps the instance alive for the work, and runs one key in order', async () => {
    scope.inRequest = true
    const log: string[] = []
    const one = gate('one', log)
    const two = gate('two', log)

    await afterResponse('k-inside', 'test', one.task)
    await afterResponse('k-inside', 'test', two.task)
    expect(scope.kept).toHaveLength(2)

    // The next booking of the company waits for both before it reads.
    let settled = false
    const waiting = afterResponseSettled('k-inside').then(() => (settled = true))
    await vi.waitFor(() => expect(log).toEqual(['one start']))
    one.release()
    await vi.waitFor(() => expect(log).toEqual(['one start', 'one end', 'two start']))
    expect(settled).toBe(false)
    two.release()
    await waiting
    expect(log).toEqual(['one start', 'one end', 'two start', 'two end'])
    await expect(afterResponseSettled('k-other')).resolves.toBeUndefined()
  })

  it('logs a failure, never rejects, and runs the next task under the key', async () => {
    scope.inRequest = true
    const log: string[] = []
    await afterResponse('k-fail', 'test', async () => {
      throw new Error('upsert refused')
    })
    await afterResponse('k-fail', 'test', async () => {
      log.push('next')
    })
    await afterResponseSettled('k-fail')
    expect(log).toEqual(['next'])
    await expect(Promise.all(scope.kept as Promise<void>[])).resolves.toBeDefined()
  })
})
