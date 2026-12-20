import { expect, it, vi } from 'vitest'

/**
 * Hem's list ships with the page's first load. Zod is 28 kB brotli of it, and
 * nothing Hem shows needs a schema: a schema lives apart from the constants
 * and types a client reads (lib/collections/batch-schema.ts).
 */
const loaded = vi.hoisted(() => new Set<string>())
vi.mock('zod', async (importOriginal) => {
  loaded.add('zod')
  return importOriginal()
})

it('loads no Zod for the daily batches Hem reads', async () => {
  await import('@/components/collections/collections-run-client')
  await import('@/components/reminders/reminder-batch-client')
  await import('@/lib/collections/batch-dialog')
  await import('@/lib/reminders/batch-dialog')
  expect([...loaded]).toEqual([])
})

it('loads no Zod for the list itself', async () => {
  await import('@/components/dashboard/AttGoraSection')
  expect([...loaded]).toEqual([])
})
