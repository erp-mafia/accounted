import { describe, expect, it } from 'vitest'
import { underlagFetchNow, type UnderlagFetchRows } from '@/lib/providers/underlag-fetch'
import type { ImportDocumentsResult } from '../import-documents'
import {
  DOCUMENT_IMPORT_SERVER_MAX_FAILURES,
  documentImportContinuesOnServer,
  documentImportServerMayStart,
  foldDocumentImportSlice,
  markDocumentImportNeedsReconnect,
  queuedDocumentImportRun,
  type DocumentImportRunSummary,
} from '../document-import-run'

/**
 * The doors that close a year read the kept run in core, without this
 * extension (lib/providers/underlag-fetch.ts). This holds that reading to the
 * runs the extension stores and to when its server starts one: a field renamed
 * here would otherwise open every door again, in silence.
 */
const NOW = Date.parse('2026-12-21T20:00:00Z')
const minutesAgo = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString()

const SLICE: ImportDocumentsResult = {
  provider: 'fortnox',
  scanned: 40,
  linked: 40,
  skipped: 0,
  unmatched: 0,
  failed: 0,
  empty: 0,
  locked: 0,
  lockedPeriods: [],
  dryRun: false,
  unmatchedSamples: [],
  failedSamples: [],
  total: 100,
  partial: true,
  nextCursor: 'file-40',
  unreachableSources: [],
}

const kept = (run: DocumentImportRunSummary | null): UnderlagFetchRows['run'] => run && { value: run, updated_at: run.updatedAt }

describe('the kept run, as the doors that close a year read it', () => {
  const read = (run: DocumentImportRunSummary | null) =>
    underlagFetchNow({ run: kept(run), started: null, job: null, acceptedConsentIds: [] }, NOW)
  const queued = queuedDocumentImportRun('fortnox', 'consent-1', minutesAgo(5))
  const midway = foldDocumentImportSlice(null, SLICE, null, minutesAgo(3))!

  it('is going from the moment the server queues it until its last slice', () => {
    expect(read(queued)).toEqual({ state: 'running', provider: 'fortnox', providerName: 'Fortnox', scanned: 0, total: 0 })
    expect(read(midway)).toEqual({ state: 'running', provider: 'fortnox', providerName: 'Fortnox', scanned: 40, total: 100 })
    const done = foldDocumentImportSlice(midway, { ...SLICE, partial: false, nextCursor: null }, 'file-40', minutesAgo(1))
    expect(done?.complete).toBe(true)
    expect(read(done)).toBeNull()
  })

  it('has stopped when it waits for a reconnect or the server gave it up', () => {
    const refused = markDocumentImportNeedsReconnect(midway, 'fortnox', 'file-40', minutesAgo(1))
    expect(read(refused)).toEqual({ state: 'stopped', provider: 'fortnox', providerName: 'Fortnox', scanned: 40, total: 100 })
    expect(read({ ...midway, serverFailures: DOCUMENT_IMPORT_SERVER_MAX_FAILURES })).toMatchObject({ state: 'stopped' })
  })

  // A year waits for a run only while somebody carries it on.
  it('is going exactly when the server would carry it on', () => {
    const nothingListed = foldDocumentImportSlice(
      null,
      { ...SLICE, scanned: 0, linked: 0, total: 0, nextCursor: null },
      null,
      minutesAgo(3),
    )!
    const facts = { connection: { id: 'consent-1', createdAt: minutesAgo(600) }, ledgerImportedAt: minutesAgo(500) }
    const runs: [DocumentImportRunSummary, boolean][] = [
      [queued, true],
      [midway, true],
      [nothingListed, false],
      [{ ...nothingListed, driver: 'server' }, true],
      [{ ...midway, driver: 'server', nextCursor: null }, false],
      [{ ...midway, complete: true, nextCursor: null }, false],
      [{ ...midway, needsReconnect: true }, false],
      [{ ...midway, serverFailures: DOCUMENT_IMPORT_SERVER_MAX_FAILURES }, false],
    ]
    for (const [run, going] of runs) {
      expect(documentImportContinuesOnServer(run, NOW, facts)).toBe(going)
      expect(read(run)?.state === 'running').toBe(going)
    }
  })
})

describe('the run that follows a register import', () => {
  const job = { created_at: minutesAgo(30) }
  const run = (startedMinutesAgo: number, overrides: Partial<DocumentImportRunSummary> = {}): DocumentImportRunSummary => ({
    ...queuedDocumentImportRun('fortnox', 'consent-1', minutesAgo(startedMinutesAgo)),
    complete: true,
    ...overrides,
  })

  it.each([
    ['no run was ever kept', null],
    ['the kept one finished before the import', run(60)],
    ['the kept one was given up before it', run(60, { complete: false, serverFailures: DOCUMENT_IMPORT_SERVER_MAX_FAILURES })],
    ['the kept one is still carried on', run(60, { complete: false })],
    ['the kept one waits for a reconnect', run(60, { complete: false, needsReconnect: true })],
    ['the kept one already followed the import', run(10)],
  ])('is expected exactly when the server starts one: %s', (_case, previous) => {
    const fetch = underlagFetchNow(
      {
        run: kept(previous),
        started: null,
        job: { provider: 'fortnox', phase: 'completed', state: 'completed', consent_id: 'consent-1', updated_at: minutesAgo(12), ...job },
        acceptedConsentIds: ['consent-1'],
      },
      NOW,
    )
    expect(fetch?.state === 'expected').toBe(documentImportServerMayStart(previous, job, NOW))
  })
})
