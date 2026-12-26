import { beforeEach, expect, it, vi } from 'vitest'

/**
 * Verifikat and the reports check their address and their filters with plain
 * functions, so Zod (28 kB brotli) stays out of both pages' first load
 * (scripts/perf/README.md, "Page budgets"). Hem's own test is
 * dashboard/__tests__/hem-first-load.test.ts.
 */
const loaded = vi.hoisted(() => new Set<string>())
vi.mock('zod', async (importOriginal) => {
  loaded.add('zod')
  return importOriginal()
})

beforeEach(() => {
  vi.resetModules()
  loaded.clear()
})

it('loads no Zod for the verifikat list', async () => {
  await import('@/components/bookkeeping/JournalEntryList')
  expect([...loaded]).toEqual([])
})

it('loads no Zod for a report', async () => {
  await import('@/components/reports/FocusedReport')
  expect([...loaded]).toEqual([])
})

it('loads no Zod for the INK2 page', async () => {
  await import('@/components/reports/INK2DeclarationView')
  expect([...loaded]).toEqual([])
})
