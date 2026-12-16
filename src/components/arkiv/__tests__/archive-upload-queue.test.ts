import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ArchiveUploadResult } from '@/lib/documents/archive-upload'
import { ARCHIVED_PLACE_WAIT_MS, readArchivedPlace, sendToArchive, type ArchivedPlace } from '../archive-upload-queue'

const file = (name: string) => new File([new Uint8Array([37, 80, 68, 70])], name, { type: 'application/pdf' })
const PLACE: ArchivedPlace = { receivedAt: '2026-11-12T10:00:00Z', place: { kind: 'voucher', voucher: 'A201', href: '/bookkeeping/je-1' } }

function steps(results: Record<string, ArchiveUploadResult>, readPlace: (id: string) => Promise<ArchivedPlace | null>) {
  const log: string[] = []
  return {
    log,
    steps: {
      started: (f: File) => {
        log.push(`started ${f.name}`)
        return f.name
      },
      failed: (key: string) => log.push(`failed ${key}`),
      stored: (key: string, id: string, deduplicated: boolean) => log.push(`stored ${key} ${id}${deduplicated ? ' had' : ''}`),
      track: (key: string, id: string) => log.push(`track ${key} ${id}`),
      placed: (key: string, already: ArchivedPlace) => log.push(`placed ${key} ${already.place.voucher}`),
      upload: async (f: File) => results[f.name],
      readPlace,
    },
  }
}

describe('sendToArchive: Arkiv\'s drop zone', () => {
  it('advances the pipeline of a file the company already had, as of a new one (a reading stopped half-way finishes)', async () => {
    const { log, steps: s } = steps(
      { 'kvitto.pdf': { ok: true, documentId: 'doc-1', deduplicated: true } },
      async () => PLACE,
    )
    await sendToArchive([file('kvitto.pdf')], s)
    // The place is read beside the run: it lands a moment later.
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(log).toEqual(['started kvitto.pdf', 'stored kvitto.pdf doc-1 had', 'track kvitto.pdf doc-1', 'placed kvitto.pdf A201'])
  })

  it('sends the next file without waiting for where the last one is', async () => {
    const never = vi.fn(() => new Promise<ArchivedPlace | null>(() => {}))
    const { log, steps: s } = steps(
      {
        'a.pdf': { ok: true, documentId: 'doc-a', deduplicated: true },
        'b.pdf': { ok: false, status: 500, body: null },
        'c.pdf': { ok: true, documentId: 'doc-c', deduplicated: false },
      },
      never,
    )
    await sendToArchive([file('a.pdf'), file('b.pdf'), file('c.pdf')], s)
    expect(log).toEqual([
      'started a.pdf',
      'stored a.pdf doc-a had',
      'track a.pdf doc-a',
      'started b.pdf',
      'failed b.pdf',
      'started c.pdf',
      'stored c.pdf doc-c',
      'track c.pdf doc-c',
    ])
    // Only a file the company had is placed.
    expect(never).toHaveBeenCalledTimes(1)
    expect(never).toHaveBeenCalledWith('doc-a')
  })
})

describe('readArchivedPlace', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('reads where the document is and when it came in', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ data: { document_id: 'doc-1', file_name: 'k.pdf', created_at: PLACE.receivedAt, place: PLACE.place } })),
    )
    expect(await readArchivedPlace('doc-1', { fetchImpl })).toEqual(PLACE)
    expect(fetchImpl.mock.calls[0][0]).toBe('/api/documents/doc-1/place')
  })

  it('gives up after the wait, so a stalled lookup leaves the row as it was', async () => {
    vi.useFakeTimers()
    const fetchImpl = vi.fn((_url: string, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(new Error('aborted')))),
    )
    const answer = readArchivedPlace('doc-1', { fetchImpl: fetchImpl as unknown as typeof fetch })
    await vi.advanceTimersByTimeAsync(ARCHIVED_PLACE_WAIT_MS)
    expect(await answer).toBeNull()
  })

  it('answers nothing for a refusal or a place this client does not know', async () => {
    expect(await readArchivedPlace('doc-1', { fetchImpl: vi.fn().mockResolvedValue(new Response('{}', { status: 404 })) })).toBeNull()
    const odd = new Response(JSON.stringify({ data: { created_at: PLACE.receivedAt, place: { kind: 'elsewhere' } } }))
    expect(await readArchivedPlace('doc-1', { fetchImpl: vi.fn().mockResolvedValue(odd) })).toBeNull()
  })
})
