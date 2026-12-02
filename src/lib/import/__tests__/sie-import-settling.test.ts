import { describe, it, expect } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createRowsMockSupabase } from '@/tests/helpers'
import {
  SIE_BANK_SWEEP_PENDING_WINDOW_MS,
  bankSweepUnfinished,
  sieImportSettling,
} from '@/lib/import/sie-import-settling'

const COMPANY = 'company-1'
const ago = (ms: number) => new Date(Date.now() - ms).toISOString()
const DAY_AND_AN_HOUR = SIE_BANK_SWEEP_PENDING_WINDOW_MS + 60 * 60 * 1000

/** A completed import a minute old, with the receipt its relink left. */
function importRow(bankSweep: Record<string, unknown> | null, extra: Record<string, unknown> = {}) {
  return {
    id: 'import-1',
    company_id: COMPANY,
    job_state: 'completed',
    job_kind: 'import',
    imported_at: ago(60_000),
    updated_at: ago(30_000),
    bank_sweep: bankSweep,
    ...extra,
  }
}

function clientWith(rows: Array<Record<string, unknown>>) {
  return createRowsMockSupabase({ sie_imports: rows }).supabase as unknown as SupabaseClient
}

describe('bankSweepUnfinished', () => {
  it('is unfinished with no receipt or a claimed one, finished when done', () => {
    expect(bankSweepUnfinished(null)).toBe(true)
    expect(bankSweepUnfinished({ state: 'running', attempt: 1 })).toBe(true)
    expect(bankSweepUnfinished({ state: 'done', auto_linked: 2 })).toBe(false)
  })
})

describe('sieImportSettling', () => {
  it.each([
    ['no receipt yet', null],
    ['a claimed receipt', { state: 'running', attempt: 1 }],
  ])('settles while a recent completed import has %s', async (_label, bankSweep) => {
    await expect(sieImportSettling(clientWith([importRow(bankSweep)]), COMPANY)).resolves.toBe(true)
  })

  it('is settled once the receipt is done', async () => {
    await expect(sieImportSettling(clientWith([importRow({ state: 'done', auto_linked: 2 })]), COMPANY)).resolves.toBe(false)
  })

  it('settles while an import job is still writing its verifikat', async () => {
    const running = importRow(null, { job_state: 'running', imported_at: null, updated_at: ago(5_000) })
    await expect(sieImportSettling(clientWith([running]), COMPANY)).resolves.toBe(true)
  })

  it('settles while a job stopped long ago waits to be resumed: resuming it runs the relink', async () => {
    const stopped = importRow(null, { job_state: 'paused', imported_at: null, updated_at: ago(60 * 24 * 60 * 60 * 1000) })
    await expect(sieImportSettling(clientWith([stopped]), COMPANY)).resolves.toBe(true)
  })

  it.each([
    ['an unfinished receipt older than the window', importRow({ state: 'running', attempt: 5 }, { imported_at: ago(DAY_AND_AN_HOUR), updated_at: ago(DAY_AND_AN_HOUR) })],
    ['an old import touched lately, from before receipts existed', importRow(null, { imported_at: ago(90 * 24 * 60 * 60 * 1000), updated_at: ago(60_000) })],
    ['a duplicate repair', importRow(null, { job_kind: 'duplicate_repair' })],
    ['an undone import', importRow(null, { job_state: 'undone' })],
    ['a failed import', importRow(null, { job_state: 'failed', imported_at: null })],
    ["another company's import", importRow(null, { company_id: 'company-2' })],
  ])('lets %s go', async (_label, row) => {
    await expect(sieImportSettling(clientWith([row]), COMPANY)).resolves.toBe(false)
  })

  it('throws when the imports cannot be read: the answer would be a guess', async () => {
    const mock = createRowsMockSupabase({ sie_imports: [] })
    mock.setTable('sie_imports', { data: null, error: { message: 'boom', code: '57014' } })
    await expect(sieImportSettling(mock.supabase as unknown as SupabaseClient, COMPANY)).rejects.toThrow('boom')
  })
})
