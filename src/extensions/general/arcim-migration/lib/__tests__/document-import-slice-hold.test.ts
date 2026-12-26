import { describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { DocumentImportRunSummary } from '../document-import-run'
import {
  BROWSER_SLICE_LEASE_MS,
  SLICE_TURN_WAIT_MS,
  holdDocumentImportSlice,
  releaseDocumentImportSlice,
} from '../document-import-slice-hold'

const NOW = Date.parse('2026-11-01T10:00:00Z')
const MINUTE = 60_000
const iso = (ms: number) => new Date(ms).toISOString()

function runningRun(overrides: Partial<DocumentImportRunSummary> = {}): DocumentImportRunSummary {
  return {
    provider: 'fortnox',
    startedAt: iso(NOW - 30 * MINUTE),
    updatedAt: iso(NOW - MINUTE),
    complete: false,
    total: 3000,
    scanned: 400,
    linked: 380,
    skipped: 0,
    unmatched: 20,
    failed: 0,
    locked: 0,
    lockedPeriods: [],
    unmatchedSamples: [],
    unreachableSources: [],
    nextCursor: 'file-400',
    needsReconnect: false,
    driver: 'browser',
    ...overrides,
  }
}

/**
 * The run's extension_data row as the database keeps it: every write moves
 * updated_at (update_updated_at_column), and an update that names an older
 * updated_at changes nothing. `beforeUpdate` runs between a read and the
 * write that follows it: another request writing in that moment.
 */
function runRow(value: DocumentImportRunSummary | null) {
  let row = value ? { id: 'row-1', user_id: 'user-first', value: value as unknown, updated_at: 'v1' } : null
  let version = 1
  const writes: DocumentImportRunSummary[] = []
  const hooks: { beforeUpdate?: () => void } = {}

  const write = (next: DocumentImportRunSummary, userId = row?.user_id ?? 'user-first') => {
    version++
    row = { id: 'row-1', user_id: userId, value: next, updated_at: `v${version}` }
    writes.push(next)
  }

  const client = {
    from(table: string) {
      expect(table).toBe('extension_data')
      const filters: Record<string, unknown> = {}
      let patch: { value: DocumentImportRunSummary; user_id?: string } | null = null
      const builder = {
        select() {
          return builder
        },
        update(next: { value: DocumentImportRunSummary; user_id?: string }) {
          patch = next
          return builder
        },
        eq(column: string, value: unknown) {
          filters[column] = value
          return builder
        },
        async maybeSingle() {
          expect(filters).toMatchObject({ company_id: 'company-1', extension_id: 'arcim-migration', key: 'document_import_run' })
          return { data: row ? { ...row } : null, error: null }
        },
        then(resolve: (value: { data: { id: string }[]; error: null }) => void) {
          // An update: compare-and-set on the version read.
          const hook = hooks.beforeUpdate
          hooks.beforeUpdate = undefined
          hook?.()
          if (!patch || !row || filters.id !== row.id || filters.updated_at !== row.updated_at) {
            resolve({ data: [], error: null })
            return
          }
          write(patch.value, patch.user_id)
          resolve({ data: [{ id: 'row-1' }], error: null })
        },
      }
      return builder
    },
  }

  return {
    supabase: client as unknown as SupabaseClient,
    stored: () => row?.value as DocumentImportRunSummary | undefined,
    member: () => row?.user_id,
    writes,
    hooks,
    /** Another request writing the row, as the fold of a slice does. */
    writeAsOther: (next: DocumentImportRunSummary) => write(next),
  }
}

const now = () => NOW

/** The slice that asks: the member whose tab drives it, on the run's connection. */
const TAB = { consentId: 'consent-1', userId: 'user-tab' }

/** A clock the hold's waits move; `onWait` is what another request does meanwhile. */
function clock(onWait: (elapsedMs: number) => void = () => {}) {
  let at = NOW
  return {
    now: () => at,
    wait: async (ms: number) => {
      at += ms
      onWait(at - NOW)
    },
    elapsed: () => at - NOW,
  }
}

describe('holdDocumentImportSlice', () => {
  it("takes the run's lease for the slice, as a tab's", async () => {
    const db = runRow(runningRun())

    const hold = await holdDocumentImportSlice('company-1', TAB, { now, supabase: db.supabase })

    expect(hold.ok).toBe(true)
    const owner = hold.ok ? hold.owner : null
    expect(owner).toMatch(/^browser:/)
    expect(db.stored()).toMatchObject({ lease: { owner, until: iso(NOW + BROWSER_SLICE_LEASE_MS) }, scanned: 400 })
  })

  it("waits for a tab's slice that holds the run, and goes on from the point it reached", async () => {
    const db = runRow(runningRun({ lease: { owner: 'browser:tab-1', until: iso(NOW + 10 * MINUTE) } }))
    // The slice whose answer the network lost folds 20 seconds later.
    const time = clock((elapsed) => {
      if (elapsed === 20_000) db.writeAsOther(runningRun({ scanned: 440, nextCursor: 'file-440' }))
    })

    const hold = await holdDocumentImportSlice('company-1', TAB, { now: time.now, wait: time.wait, supabase: db.supabase })

    expect(hold).toMatchObject({ ok: true, owner: expect.stringMatching(/^browser:/), run: { nextCursor: 'file-440' } })
    expect(time.elapsed()).toBe(20_000)
    // The lease runs from the moment the slice got its turn.
    expect(db.stored()?.lease?.until).toBe(iso(NOW + 20_000 + BROWSER_SLICE_LEASE_MS))
  })

  it("says whose run it is when the tab's slice still holds it after the wait", async () => {
    const held = runningRun({ lease: { owner: 'browser:tab-1', until: iso(NOW + 10 * MINUTE) } })
    const db = runRow(held)
    const time = clock()

    const hold = await holdDocumentImportSlice('company-1', TAB, { now: time.now, wait: time.wait, supabase: db.supabase })

    expect(hold).toEqual({ ok: false, run: held })
    expect(time.elapsed()).toBe(SLICE_TURN_WAIT_MS)
    expect(db.writes).toHaveLength(0)
  })

  it("does not wait for a slice of another connection's run", async () => {
    const held = runningRun({
      provider: 'bokio', consentId: 'consent-bokio', lease: { owner: 'browser:tab-1', until: iso(NOW + 10 * MINUTE) },
    })
    const db = runRow(held)
    const time = clock()

    const hold = await holdDocumentImportSlice('company-1', TAB, { now: time.now, wait: time.wait, supabase: db.supabase })

    expect(hold).toEqual({ ok: false, run: held })
    expect(time.elapsed()).toBe(0)
  })

  it('holds the run as the member whose tab drives the slice, and a release leaves that as it is', async () => {
    const db = runRow(runningRun())

    const hold = await holdDocumentImportSlice('company-1', TAB, { now, supabase: db.supabase })
    expect(db.member()).toBe('user-tab')

    await releaseDocumentImportSlice('company-1', hold.ok ? (hold.owner ?? '') : '', { supabase: db.supabase })
    expect(db.stored()).not.toHaveProperty('lease')
    expect(db.member()).toBe('user-tab')
  })

  it('takes a run whose slice lease ran out: the platform ended that slice', async () => {
    const db = runRow(runningRun({ lease: { owner: 'browser:tab-1', until: iso(NOW - MINUTE) } }))

    const hold = await holdDocumentImportSlice('company-1', TAB, { now, supabase: db.supabase })

    expect(hold.ok && hold.owner).toMatch(/^browser:/)
    expect(db.stored()?.lease?.owner).not.toBe('browser:tab-1')
  })

  it('lets only one of two slices that arrive together hold the run', async () => {
    const db = runRow(runningRun())
    // This request read the row; the other tab's hold lands before its write.
    db.hooks.beforeUpdate = () =>
      db.writeAsOther(runningRun({ lease: { owner: 'browser:other-tab', until: iso(NOW + BROWSER_SLICE_LEASE_MS) } }))

    const time = clock()

    const second = await holdDocumentImportSlice('company-1', TAB, { now: time.now, wait: time.wait, supabase: db.supabase })

    expect(second.ok).toBe(false)
    expect(db.stored()?.lease?.owner).toBe('browser:other-tab')
  })

  it("takes the run when the write it lost to was a slice's fold that let go", async () => {
    const db = runRow(runningRun({ lease: { owner: 'browser:tab-1', until: iso(NOW - MINUTE) } }))
    db.hooks.beforeUpdate = () => db.writeAsOther(runningRun({ scanned: 440, nextCursor: 'file-440' }))

    const hold = await holdDocumentImportSlice('company-1', TAB, { now, supabase: db.supabase })

    expect(hold.ok && hold.owner).toMatch(/^browser:/)
    expect(db.stored()).toMatchObject({ scanned: 440, lease: { owner: hold.ok ? hold.owner : '' } })
  })

  it('does not wait for a server worker, which holds the run for minutes', async () => {
    const held = runningRun({ driver: 'server', lease: { owner: 'worker-1', until: iso(NOW + 10 * MINUTE) } })
    const db = runRow(held)
    const time = clock()

    const hold = await holdDocumentImportSlice('company-1', TAB, { now: time.now, wait: time.wait, supabase: db.supabase })

    expect(hold).toEqual({ ok: false, run: held })
    expect(time.elapsed()).toBe(0)
  })

  it("takes over the worker lease the route let go of: the request starts a run of its own", async () => {
    const db = runRow(runningRun({ driver: 'server', lease: { owner: 'worker-1', until: iso(NOW + 10 * MINUTE) } }))

    const hold = await holdDocumentImportSlice('company-1', TAB, { now, letGoOf: 'worker-1', supabase: db.supabase })

    expect(hold.ok && hold.owner).toMatch(/^browser:/)
    expect(db.stored()?.lease?.owner).toMatch(/^browser:/)
  })

  it("never takes over a tab's slice, whatever the route named", async () => {
    const db = runRow(runningRun({ lease: { owner: 'browser:tab-1', until: iso(NOW + 10 * MINUTE) } }))
    const time = clock()

    const hold = await holdDocumentImportSlice('company-1', TAB, {
      now: time.now, wait: time.wait, letGoOf: 'browser:tab-1', supabase: db.supabase,
    })

    expect(hold.ok).toBe(false)
    expect(db.stored()?.lease?.owner).toBe('browser:tab-1')
  })

  it('holds nothing for a company that keeps no run yet: the first slice creates it', async () => {
    const db = runRow(null)

    expect(await holdDocumentImportSlice('company-1', TAB, { now, supabase: db.supabase })).toEqual({ ok: true, owner: null, run: null })
    expect(db.writes).toHaveLength(0)
  })

  it('also holds a finished run while a new run from the top makes its first slice', async () => {
    const db = runRow(runningRun({ complete: true, nextCursor: null }))

    const hold = await holdDocumentImportSlice('company-1', TAB, { now, supabase: db.supabase })

    expect(hold.ok && hold.owner).toMatch(/^browser:/)
    const time = clock()
    const second = await holdDocumentImportSlice('company-1', TAB, { now: time.now, wait: time.wait, supabase: db.supabase })
    expect(second.ok).toBe(false)
  })
})

describe('releaseDocumentImportSlice', () => {
  it("drops the slice's own lease and keeps the rest of the run", async () => {
    const db = runRow(runningRun({ lease: { owner: 'browser:mine', until: iso(NOW + 10 * MINUTE) } }))

    await releaseDocumentImportSlice('company-1', 'browser:mine', { supabase: db.supabase })

    expect(db.stored()).not.toHaveProperty('lease')
    expect(db.stored()).toMatchObject({ scanned: 400, nextCursor: 'file-400' })
  })

  it('writes nothing once the fold let go, or when the lease is another slice\'s', async () => {
    const folded = runRow(runningRun())
    await releaseDocumentImportSlice('company-1', 'browser:mine', { supabase: folded.supabase })
    expect(folded.writes).toHaveLength(0)

    const other = runRow(runningRun({ lease: { owner: 'browser:next-tab', until: iso(NOW + 10 * MINUTE) } }))
    await releaseDocumentImportSlice('company-1', 'browser:mine', { supabase: other.supabase })
    expect(other.writes).toHaveLength(0)
    expect(other.stored()?.lease?.owner).toBe('browser:next-tab')
  })

  it('reads again when a write came between, and drops the lease if it is still its own', async () => {
    const db = runRow(runningRun({ lease: { owner: 'browser:mine', until: iso(NOW + 10 * MINUTE) } }))
    db.hooks.beforeUpdate = () =>
      db.writeAsOther(runningRun({ unmatched: 21, lease: { owner: 'browser:mine', until: iso(NOW + 10 * MINUTE) } }))

    await releaseDocumentImportSlice('company-1', 'browser:mine', { supabase: db.supabase })

    expect(db.stored()).not.toHaveProperty('lease')
    expect(db.stored()).toMatchObject({ unmatched: 21 })
  })
})
