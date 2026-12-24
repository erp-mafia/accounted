/* eslint-disable @typescript-eslint/no-explicit-any */
import { createHash } from 'node:crypto'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

vi.mock('@/lib/reports/full-archive-export', () => ({
  streamFullArchive: vi.fn(),
  streamBaseDataArchive: vi.fn(),
  ARCHIVE_OVERHEAD_BYTES: 8 * 1024 * 1024,
}))

vi.mock('@/lib/reports/archive-readme', () => ({
  buildDriveFolderReadme: vi.fn().mockReturnValue('README TEXT'),
}))

// performSync builds archives with a service-role client (the documents
// bucket SELECT policy is per-uploader-folder, so a user-bound client would
// drop colleague-uploaded files from the backup). The archive generators are
// mocked above, so a bare stub is enough here.
vi.mock('@/lib/supabase/server', () => ({
  createServiceClient: vi.fn(() => ({ storage: { from: vi.fn() } })),
}))

vi.mock('@/lib/branding/service', () => ({
  getBranding: () => ({ appName: 'Accounted', appUrl: 'https://app.test' }),
}))

vi.mock('../google-oauth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../google-oauth')>()
  return {
    ...actual,
    getOAuthEnv: vi.fn().mockReturnValue({
      clientId: 'client-id',
      clientSecret: 'client-secret',
      redirectUri: 'https://app.test/callback',
    }),
    refreshAccessToken: vi.fn(),
  }
})

vi.mock('../google-drive', () => {
  class DriveFileGoneError extends Error {}
  return {
    ensureFolder: vi.fn(),
    uploadFile: vi.fn(),
    updateFile: vi.fn(),
    getFileMeta: vi.fn(),
    DriveFileGoneError,
  }
})

vi.mock('../crypto', () => ({
  decryptToken: vi.fn().mockReturnValue('plain-refresh-token'),
}))

import {
  performSync,
  CONNECTION_KEY,
  LAST_SYNC_KEY,
  ARCHIVE_FORMAT_VERSION,
  SIZE_LIMIT_BYTES,
  arkivFileName,
} from '../sync'
import { GoogleTokenRefreshError, refreshAccessToken } from '../google-oauth'
import { CloudScopeMissingError, type FileBytes } from '../cloud-provider'
import {
  DriveFileGoneError,
  ensureFolder,
  getFileMeta,
  updateFile,
  uploadFile,
} from '../google-drive'
import {
  streamFullArchive,
  streamBaseDataArchive,
} from '@/lib/reports/full-archive-export'
import type { CloudConnection, CloudLastSync } from '../../types'
import { ExecutionBudgetExceeded, withExecutionDeadline } from '@/lib/http/execution-budget'

const mockRefreshAccessToken = vi.mocked(refreshAccessToken)
const mockEnsureFolder = vi.mocked(ensureFolder)
const mockGetFileMeta = vi.mocked(getFileMeta)
const mockUploadFile = vi.mocked(uploadFile)
const mockUpdateFile = vi.mocked(updateFile)
const mockStreamFullArchive = vi.mocked(streamFullArchive)
const mockStreamBaseDataArchive = vi.mocked(streamBaseDataArchive)

function makeConnection(
  overrides: Partial<CloudConnection> = {}
): CloudConnection {
  return {
    refresh_token_encrypted: 'encrypted-token',
    account_email: 'user@example.com',
    connected_at: '2026-01-01T00:00:00.000Z',
    root_folder_id: 'root-1',
    company_folder_id: 'company-1',
    ...overrides,
  }
}

const PERIOD = { id: 'p-2024', period_start: '2024-01-01', period_end: '2024-12-31' }
const ENTRY = { id: 'e-1', fiscal_period_id: 'p-2024', updated_at: '2024-06-01T00:00:00Z' }
const AUDIT_AT = '2026-07-01T00:00:00Z'

interface MockData {
  connection?: CloudConnection | null
  lastSync?: CloudLastSync | null
  periods?: (typeof PERIOD)[]
  entries?: (typeof ENTRY)[]
  docs?: {
    id: string
    journal_entry_id: string | null
    file_size_bytes: number | null
    created_at: string | null
  }[]
  auditAt?: string
  rattelser?: { journal_entry_id: string; created_at: string }[]
  retags?: { journal_entry_id: string; created_at: string }[]
  /** The stored record whose read gets no answer. */
  unanswered?: string
}

/**
 * Table-routed supabase stub: performSync touches extension_data (connection,
 * last-sync), company_settings, fiscal_periods, journal_entries,
 * document_attachments and audit_log. Thenable chains resolve per table.
 */
function makeSupabase(data: MockData) {
  const upsert = vi.fn().mockResolvedValue({ error: null })
  const from = vi.fn().mockImplementation((table: string) => {
    let key: string | null = null
    const chain: any = {
      upsert,
      maybeSingle: vi.fn().mockImplementation(() => {
        if (table === 'extension_data') {
          if (data.unanswered && key === data.unanswered) {
            return Promise.resolve({ data: null, error: { message: 'TypeError: fetch failed', code: '' } })
          }
          if (key === 'google_drive_last_sync') {
            return Promise.resolve({
              data: data.lastSync ? { value: data.lastSync } : null,
            })
          }
          return Promise.resolve({
            data: data.connection ? { value: data.connection } : null,
          })
        }
        if (table === 'company_settings') {
          return Promise.resolve({
            data: { company_name: 'Testbolag AB', org_number: '556000-0000' },
          })
        }
        return Promise.resolve({ data: null })
      }),
      then: (resolve: (v: unknown) => void) => {
        if (table === 'fiscal_periods') {
          return resolve({ data: data.periods ?? [PERIOD], error: null })
        }
        if (table === 'journal_entries') {
          return resolve({ data: data.entries ?? [ENTRY], error: null })
        }
        if (table === 'document_attachments') {
          return resolve({ data: data.docs ?? [], error: null })
        }
        if (table === 'journal_entry_rattelse_log') {
          return resolve({ data: data.rattelser ?? [], error: null })
        }
        if (table === 'dimension_retag_log') {
          return resolve({ data: data.retags ?? [], error: null })
        }
        if (table === 'audit_log') {
          return resolve({
            data: [{ created_at: data.auditAt ?? AUDIT_AT }],
            error: null,
          })
        }
        return resolve({ data: [], error: null })
      },
    }
    const passthrough = ['select', 'eq', 'neq', 'in', 'order', 'range', 'limit']
    for (const method of passthrough) {
      chain[method] = vi.fn().mockImplementation((col?: string, val?: string) => {
        if (method === 'eq' && col === 'key') key = val ?? null
        return chain
      })
    }
    return chain
  })
  return { supabase: { from } as any, from, upsert }
}

function syncParams(supabase: any, overrides: Record<string, unknown> = {}) {
  return {
    supabase,
    companyId: 'company-1',
    userId: 'user-1',
    origin: 'https://app.test',
    includeDocuments: true,
    ...overrides,
  }
}

/** Read a file to its end, as a provider does to send it. */
async function readAll(data: FileBytes): Promise<Buffer> {
  const parts: Uint8Array[] = []
  for await (const part of data()) parts.push(part)
  return Buffer.concat(parts)
}

function sha256(data: ArrayBuffer | string): string {
  return createHash('sha256')
    .update(typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.from(data))
    .digest('hex')
}

// Fingerprints performSync derives from the fixture above.
const PERIOD_FP = `v${ARCHIVE_FORMAT_VERSION}|1|${ENTRY.updated_at}|0||docs:1`
const BASE_FP = `v${ARCHIVE_FORMAT_VERSION}|${AUDIT_AT}|0||docs:1`
const README_FP = `v${ARCHIVE_FORMAT_VERSION}|${sha256('README TEXT').slice(0, 16)}`

function upToDateLastSync(): CloudLastSync {
  return {
    at: '2026-07-11T03:00:00.000Z',
    folder_id: 'company-1',
    files: [
      {
        kind: 'period',
        period_id: PERIOD.id,
        file_id: 'drive-period',
        file_name: 'Arkiv 2024.zip',
        size_bytes: 100,
        fingerprint: PERIOD_FP,
        sha256: 'x',
        included_documents: true,
        uploaded_at: '2026-07-11T03:00:00.000Z',
      },
      {
        kind: 'base',
        file_id: 'drive-base',
        file_name: 'Grunddata.zip',
        size_bytes: 50,
        fingerprint: BASE_FP,
        sha256: 'y',
        included_documents: true,
        uploaded_at: '2026-07-11T03:00:00.000Z',
      },
      {
        kind: 'readme',
        file_id: 'drive-readme',
        file_name: 'LÄSMIG.txt',
        size_bytes: 11,
        fingerprint: README_FP,
        sha256: 'z',
        included_documents: true,
        uploaded_at: '2026-07-11T03:00:00.000Z',
      },
    ],
    total_size_bytes: 161,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  mockGetFileMeta.mockResolvedValue({ id: 'company-1', name: 'Testbolag', trashed: false })
  mockRefreshAccessToken.mockResolvedValue({ access_token: 'fresh-token', expires_in: 3600 })
  mockStreamFullArchive.mockImplementation(async function* () {
    yield new Uint8Array(8)
  })
  mockStreamBaseDataArchive.mockImplementation(async function* () {
    yield new Uint8Array(16)
  })
  mockUploadFile.mockImplementation(async (_t, _folder, name, data) => ({
    id: `created-${name}`,
    name,
    size_bytes: (await readAll(data)).length,
    web_view_link: `https://drive.google.com/file/d/created-${name}/view`,
  }))
  mockUpdateFile.mockImplementation(async (_t, fileId, data) => ({
    id: fileId,
    name: 'updated',
    size_bytes: (await readAll(data)).length,
    web_view_link: `https://drive.google.com/file/d/${fileId}/view`,
  }))
})

describe('performSync needs_reauth handling', () => {
  it('flags the connection needs_reauth when Google returns 400 invalid_grant', async () => {
    const { supabase, upsert } = makeSupabase({ connection: makeConnection() })
    mockRefreshAccessToken.mockRejectedValueOnce(
      new GoogleTokenRefreshError(
        400,
        '{"error":"invalid_grant","error_description":"Token has been expired or revoked."}'
      )
    )

    const result = await performSync(syncParams(supabase))

    expect(result).toMatchObject({ ok: false, reason: 'needs_reauth' })
    expect(upsert).toHaveBeenCalledTimes(1)
    const [payload] = upsert.mock.calls[0]
    expect(payload.key).toBe(CONNECTION_KEY)
    expect(payload.value.status).toBe('needs_reauth')
    expect(payload.value.needs_reauth_at).toEqual(expect.any(String))
    expect(payload.value.account_email).toBe('user@example.com')
    expect(mockStreamFullArchive).not.toHaveBeenCalled()
    expect(mockUploadFile).not.toHaveBeenCalled()
  })

  it('rethrows transient refresh failures (5xx) without flagging', async () => {
    const { supabase, upsert } = makeSupabase({ connection: makeConnection() })
    mockRefreshAccessToken.mockRejectedValueOnce(
      new GoogleTokenRefreshError(500, 'Internal Server Error')
    )

    await expect(performSync(syncParams(supabase))).rejects.toThrow(/500/)
    expect(upsert).not.toHaveBeenCalled()
  })

  it('clears a stale needs_reauth flag after a successful refresh', async () => {
    const { supabase, upsert } = makeSupabase({
      connection: makeConnection({
        status: 'needs_reauth',
        needs_reauth_at: '2026-07-01T03:00:00.000Z',
      }),
    })

    const result = await performSync(syncParams(supabase))

    expect(result.ok).toBe(true)
    const connectionSave = upsert.mock.calls.find(
      ([payload]) => payload.key === CONNECTION_KEY
    )
    expect(connectionSave).toBeDefined()
    expect(connectionSave![0].value.status).toBe('active')
  })

  it('returns not_connected when no connection exists', async () => {
    const { supabase } = makeSupabase({ connection: null })

    const result = await performSync(syncParams(supabase))

    expect(result).toMatchObject({ ok: false, reason: 'not_connected' })
    expect(mockRefreshAccessToken).not.toHaveBeenCalled()
  })
})

describe('performSync with a grant that lacks the Drive scope (B12)', () => {
  const scopeError = () =>
    new CloudScopeMissingError(
      'Google Drive',
      'Drive API 403: Request had insufficient authentication scopes.'
    )

  it('flags needs_reauth (missing_scope) when the first Drive call is refused', async () => {
    // The production shape: connected, never got a folder, refused every night.
    const { supabase, upsert } = makeSupabase({
      connection: makeConnection({ root_folder_id: null, company_folder_id: null }),
    })
    mockEnsureFolder.mockRejectedValueOnce(scopeError())

    const result = await performSync(syncParams(supabase))

    expect(result).toMatchObject({
      ok: false,
      reason: 'needs_reauth',
      reauthReason: 'missing_scope',
    })
    expect(upsert).toHaveBeenCalledTimes(1)
    const [payload] = upsert.mock.calls[0]
    expect(payload.key).toBe(CONNECTION_KEY)
    expect(payload.value).toMatchObject({
      status: 'needs_reauth',
      needs_reauth_reason: 'missing_scope',
      needs_reauth_at: expect.any(String),
      account_email: 'user@example.com',
    })
    expect(mockStreamFullArchive).not.toHaveBeenCalled()
  })

  it('flags it when an upload is refused for the scope', async () => {
    const { supabase, upsert } = makeSupabase({ connection: makeConnection() })
    mockUploadFile.mockRejectedValueOnce(scopeError())

    const result = await performSync(syncParams(supabase))

    expect(result).toMatchObject({ ok: false, reason: 'needs_reauth', reauthReason: 'missing_scope' })
    const connectionSave = upsert.mock.calls.find(([p]) => p.key === CONNECTION_KEY)
    expect(connectionSave![0].value.needs_reauth_reason).toBe('missing_scope')
  })

  it('keeps the original needs_reauth_at of an incident already flagged', async () => {
    const { supabase, upsert } = makeSupabase({
      connection: makeConnection({
        status: 'needs_reauth',
        needs_reauth_at: '2026-07-01T03:00:00.000Z',
        needs_reauth_reason: 'missing_scope',
      }),
    })
    mockGetFileMeta.mockRejectedValueOnce(scopeError())

    await performSync(syncParams(supabase))

    const [payload] = upsert.mock.calls[0]
    expect(payload.value.needs_reauth_at).toBe('2026-07-01T03:00:00.000Z')
  })

  it('records a dead refresh token as token_revoked', async () => {
    const { supabase, upsert } = makeSupabase({ connection: makeConnection() })
    mockRefreshAccessToken.mockRejectedValueOnce(
      new GoogleTokenRefreshError(400, '{"error":"invalid_grant"}')
    )

    const result = await performSync(syncParams(supabase))

    expect(result).toMatchObject({ reason: 'needs_reauth', reauthReason: 'token_revoked' })
    expect(upsert.mock.calls[0][0].value.needs_reauth_reason).toBe('token_revoked')
  })

  it('keeps an ordinary Drive failure a thrown error, connection untouched', async () => {
    const { supabase, upsert } = makeSupabase({ connection: makeConnection() })
    mockGetFileMeta.mockRejectedValueOnce(new Error('Drive API 500: backend error'))

    await expect(performSync(syncParams(supabase))).rejects.toThrow(/500/)
    expect(upsert).not.toHaveBeenCalled()
  })

  it('clears the reason together with the flag once Drive answers again', async () => {
    const { supabase, upsert } = makeSupabase({
      connection: makeConnection({
        status: 'needs_reauth',
        needs_reauth_at: '2026-07-01T03:00:00.000Z',
        needs_reauth_reason: 'missing_scope',
      }),
    })

    const result = await performSync(syncParams(supabase))

    expect(result.ok).toBe(true)
    const connectionSave = upsert.mock.calls.find(([p]) => p.key === CONNECTION_KEY)
    expect(connectionSave![0].value.status).toBe('active')
    expect(connectionSave![0].value.needs_reauth_reason).toBeUndefined()
  })
})

describe('performSync startDeadline', () => {
  it('starts no archive once the deadline has passed', async () => {
    const { supabase, upsert } = makeSupabase({ connection: makeConnection() })

    const result = await performSync(
      syncParams(supabase, { startDeadline: Date.now() - 1 })
    )

    expect(result).toMatchObject({ ok: false, reason: 'deferred' })
    expect(mockStreamFullArchive).not.toHaveBeenCalled()
    expect(mockUploadFile).not.toHaveBeenCalled()
    expect(upsert).not.toHaveBeenCalled()
  })

  it('keeps the archives finished before the deadline and stops at the next', async () => {
    let now = 1_000_000
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now)
    try {
      // Building the year archive takes longer than the time left.
      mockStreamFullArchive.mockImplementationOnce(async function* () {
        now += 200_000
        yield new Uint8Array(8)
      })
      const { supabase, upsert } = makeSupabase({ connection: makeConnection() })

      const result = await performSync(syncParams(supabase, { startDeadline: 1_100_000 }))

      expect(result).toMatchObject({ ok: false, reason: 'deferred' })
      expect(mockUploadFile).toHaveBeenCalledTimes(1)
      expect(mockStreamBaseDataArchive).not.toHaveBeenCalled()
      // The finished archive is persisted, so the next run skips it.
      const snapshots = upsert.mock.calls.filter(([p]) => p.key === LAST_SYNC_KEY)
      expect(snapshots).toHaveLength(1)
      expect(snapshots[0][0].value.files).toHaveLength(1)
    } finally {
      clock.mockRestore()
    }
  })

  it('completes an up-to-date backup whatever the deadline', async () => {
    const { supabase } = makeSupabase({
      connection: makeConnection(),
      lastSync: upToDateLastSync(),
    })

    const result = await performSync(
      syncParams(supabase, { startDeadline: Date.now() - 1 })
    )

    expect(result).toMatchObject({ ok: true, uploadedCount: 0 })
  })
})

const UNTIL_DEADLINE_MS = 1000

/**
 * A database read nobody answers, on a faked clock: time runs on to the
 * deadline, and the read ends only when the signal its caller attaches
 * aborts it, as PostgREST's builder does.
 */
function neverAnswers() {
  let signal: AbortSignal | undefined
  const query = {
    abortSignal(given: AbortSignal) {
      signal = given
      return query
    },
    then(resolve: (value: unknown) => void) {
      signal?.addEventListener(
        'abort',
        () => resolve({ data: null, error: { message: 'AbortError: This operation was aborted', code: '' } }),
        { once: true }
      )
      vi.advanceTimersByTime(UNTIL_DEADLINE_MS)
    },
  }
  return query as unknown as PromiseLike<{ data: null; error: { message: string } }> & {
    abortSignal(given: AbortSignal): unknown
  }
}

describe('performSync under an execution deadline', () => {
  // The clock stands still until the read in question is under way. On the
  // real clock a slow moment could pass the deadline before that.
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('gives up its first read, the connection, when it never answers', async () => {
    const { supabase, from } = makeSupabase({ connection: makeConnection() })
    from.mockImplementationOnce(() => {
      const chain: any = { select: () => chain, eq: () => chain, maybeSingle: () => neverAnswers() }
      return chain
    })

    await expect(
      withExecutionDeadline(Date.now() + UNTIL_DEADLINE_MS, 'test', () => performSync(syncParams(supabase)))
    ).rejects.toBeInstanceOf(ExecutionBudgetExceeded)
    // Not taken for a missing connection: nothing is flagged or written.
    expect(mockRefreshAccessToken).not.toHaveBeenCalled()
  })

  it('gives up an archive whose own read never answers, while the provider waits for its bytes', async () => {
    const { supabase, upsert } = makeSupabase({ connection: makeConnection() })
    mockStreamFullArchive.mockImplementationOnce(async function* () {
      vi.advanceTimersByTime(UNTIL_DEADLINE_MS)
      await new Promise(() => undefined)
      yield new Uint8Array(8)
    })

    await expect(
      withExecutionDeadline(Date.now() + UNTIL_DEADLINE_MS, 'test', () => performSync(syncParams(supabase)))
    ).rejects.toBeInstanceOf(ExecutionBudgetExceeded)
    expect(mockUploadFile).toHaveBeenCalledTimes(1)
    expect(upsert.mock.calls.filter(([p]) => p.key === LAST_SYNC_KEY)).toHaveLength(0)
  })

  it('uploads as before when every request answers in time', async () => {
    const { supabase } = makeSupabase({ connection: makeConnection() })

    const result = await withExecutionDeadline(Date.now() + 60_000, 'test', () =>
      performSync(syncParams(supabase))
    )

    expect(result).toMatchObject({ ok: true, uploadedCount: 3 })
  })
})

describe('performSync per-fiscal-year layout', () => {
  it('ignores extension runtime state when fingerprinting Grunddata', async () => {
    const { supabase, from } = makeSupabase({
      connection: makeConnection(),
      lastSync: upToDateLastSync(),
    })

    await performSync(syncParams(supabase))

    const auditCallIndex = from.mock.calls.findIndex(([table]) => table === 'audit_log')
    expect(auditCallIndex).toBeGreaterThanOrEqual(0)
    const auditQuery = from.mock.results[auditCallIndex].value
    expect(auditQuery.neq).toHaveBeenCalledWith('table_name', 'extension_data')
    expect(auditQuery.order).toHaveBeenNthCalledWith(1, 'created_at', { ascending: false })
    expect(auditQuery.order).toHaveBeenNthCalledWith(2, 'id', { ascending: false })
  })

  it('uploads one archive per period plus Grunddata and the folder README on first sync', async () => {
    const { supabase, upsert } = makeSupabase({ connection: makeConnection() })

    const result = await performSync(syncParams(supabase))

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.uploadedCount).toBe(3)
    expect(result.skippedCount).toBe(0)
    expect(result.webViewLink).toBe('https://drive.google.com/drive/folders/company-1')
    expect(mockUploadFile).toHaveBeenCalledTimes(3)
    const names = mockUploadFile.mock.calls.map((c) => c[2])
    expect(names).toEqual(['Arkiv 2024.zip', 'Grunddata.zip', 'LÄSMIG.txt'])

    const lastSyncSaves = upsert.mock.calls.filter(([p]) => p.key === LAST_SYNC_KEY)
    // Progressive persistence: one snapshot per upload + the final one.
    expect(lastSyncSaves.length).toBe(4)
    const final = lastSyncSaves[lastSyncSaves.length - 1][0].value as CloudLastSync
    expect(final.files).toHaveLength(3)
    expect(final.total_size_bytes).toBe(8 + 16 + Buffer.from('README TEXT').length)
    const periodFile = final.files!.find((f) => f.kind === 'period')!
    expect(periodFile.fingerprint).toBe(PERIOD_FP)
    expect(periodFile.sha256).toBe(sha256(new ArrayBuffer(8)))
    expect(periodFile.included_documents).toBe(true)
  })

  it('builds each archive only while the provider reads it', async () => {
    const { supabase } = makeSupabase({ connection: makeConnection() })
    const builtBeforeUpload: number[] = []
    mockUploadFile.mockImplementation(async (_t, _folder, name, data) => {
      builtBeforeUpload.push(
        mockStreamFullArchive.mock.calls.length + mockStreamBaseDataArchive.mock.calls.length
      )
      return { id: `created-${name}`, name, size_bytes: (await readAll(data)).length, web_view_link: '' }
    })

    const result = await performSync(syncParams(supabase))

    expect(result.ok).toBe(true)
    // No archive is made ahead of its upload and held whole meanwhile: each
    // is sent while it is written.
    expect(builtBeforeUpload).toEqual([0, 1, 2])
  })

  it('records the hash of the read that was stored when the provider reads a file twice', async () => {
    const { supabase, upsert } = makeSupabase({ connection: makeConnection() })
    let builds = 0
    mockStreamFullArchive.mockImplementation(async function* () {
      builds++
      yield new Uint8Array(8).fill(builds)
    })
    // A checksum mismatch: the provider sends the file over, reading it again.
    mockUploadFile.mockImplementationOnce(async (_t, _folder, name, data) => {
      await readAll(data)
      const second = await readAll(data)
      return { id: `created-${name}`, name, size_bytes: second.length, web_view_link: '' }
    })

    await performSync(syncParams(supabase))

    const snapshots = upsert.mock.calls.filter(([p]) => p.key === LAST_SYNC_KEY)
    const final = snapshots[snapshots.length - 1][0].value as CloudLastSync
    const periodFile = final.files!.find((f) => f.kind === 'period')!
    expect(periodFile.sha256).toBe(sha256(new Uint8Array(8).fill(2).buffer))
  })

  it('fails rather than record a file the provider did not read to its end', async () => {
    const { supabase, upsert } = makeSupabase({ connection: makeConnection() })
    mockUploadFile.mockImplementationOnce(async (_t, _folder, name) => ({
      id: `created-${name}`,
      name,
      size_bytes: 8,
      web_view_link: '',
    }))

    await expect(performSync(syncParams(supabase))).rejects.toThrow(/without reading it to its end/)
    expect(upsert.mock.calls.filter(([p]) => p.key === LAST_SYNC_KEY)).toHaveLength(0)
  })

  it('skips everything when fingerprints are unchanged', async () => {
    const { supabase, upsert } = makeSupabase({
      connection: makeConnection(),
      lastSync: upToDateLastSync(),
    })

    const result = await performSync(syncParams(supabase))

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.uploadedCount).toBe(0)
    expect(result.skippedCount).toBe(3)
    expect(mockStreamFullArchive).not.toHaveBeenCalled()
    expect(mockStreamBaseDataArchive).not.toHaveBeenCalled()
    expect(mockUploadFile).not.toHaveBeenCalled()
    expect(mockUpdateFile).not.toHaveBeenCalled()
    // The final snapshot still refreshes `at` so the card shows recency.
    const lastSyncSaves = upsert.mock.calls.filter(([p]) => p.key === LAST_SYNC_KEY)
    expect(lastSyncSaves.length).toBe(1)
    // A record from before the account was stored is trusted, then stamped.
    expect(lastSyncSaves[0][0].value.account_email).toBe('user@example.com')
  })

  describe('while the storage or the database is away', () => {
    /** Makes the year's archive, telling as often as `outages` says that a file was left out of it. */
    const yearWith = (...outages: boolean[]) => {
      for (const outage of outages) {
        mockStreamFullArchive.mockImplementationOnce(async function* (_client, _company, options) {
          yield new Uint8Array(4)
          if (outage) options.on_outage?.()
          yield new Uint8Array(4)
        })
      }
    }
    const lastSaved = (upsert: ReturnType<typeof vi.fn>) =>
      upsert.mock.calls.filter(([p]) => p.key === LAST_SYNC_KEY).at(-1)![0].value as CloudLastSync
    const fingerprintOf = (sync: CloudLastSync, kind: string) => sync.files!.find((f) => f.kind === kind)!.fingerprint

    it('uploads a year that a file was left out of, and makes it again on the next run though nothing changed', async () => {
      yearWith(true)
      const first = makeSupabase({ connection: makeConnection() })

      expect(await performSync(syncParams(first.supabase))).toMatchObject({ ok: true, uploadedCount: 3 })
      const afterOutage = lastSaved(first.upsert)
      expect(fingerprintOf(afterOutage, 'period')).not.toBe(PERIOD_FP)
      expect(fingerprintOf(afterOutage, 'base')).toBe(BASE_FP)

      // The night after: only that year, in place, and then it is done.
      yearWith(false)
      const second = makeSupabase({ connection: makeConnection(), lastSync: afterOutage })

      expect(await performSync(syncParams(second.supabase))).toMatchObject({ ok: true, uploadedCount: 1, skippedCount: 2 })
      expect(mockUpdateFile.mock.calls.map((c) => c[1])).toEqual(['created-Arkiv 2024.zip'])
      expect(fingerprintOf(lastSaved(second.upsert), 'period')).toBe(PERIOD_FP)
    })

    it('makes Grunddata again too', async () => {
      mockStreamBaseDataArchive.mockImplementationOnce(async function* (_client, _company, options) {
        options?.on_outage?.()
        yield new Uint8Array(16)
      })
      const { supabase, upsert } = makeSupabase({ connection: makeConnection() })

      await performSync(syncParams(supabase))

      expect(fingerprintOf(lastSaved(upsert), 'base')).not.toBe(BASE_FP)
      expect(fingerprintOf(lastSaved(upsert), 'period')).toBe(PERIOD_FP)
    })

    it('goes by the read that was stored when the provider reads the file twice', async () => {
      yearWith(true, false)
      mockUploadFile.mockImplementationOnce(async (_t, _folder, name, data) => {
        await readAll(data)
        return { id: `created-${name}`, name, size_bytes: (await readAll(data)).length, web_view_link: '' }
      })
      const { supabase, upsert } = makeSupabase({ connection: makeConnection() })

      await performSync(syncParams(supabase))

      expect(fingerprintOf(lastSaved(upsert), 'period')).toBe(PERIOD_FP)
    })

    it.each([
      ['the connection', CONNECTION_KEY],
      ['what is uploaded already', LAST_SYNC_KEY],
    ])('stops when it cannot read %s: not a missing one, and nothing is uploaded beside the old files', async (_what, unanswered) => {
      const { supabase, upsert } = makeSupabase({
        connection: makeConnection(),
        lastSync: upToDateLastSync(),
        unanswered,
      })

      await expect(performSync(syncParams(supabase))).rejects.toThrow(/fetch failed/)
      expect(mockUploadFile).not.toHaveBeenCalled()
      expect(upsert.mock.calls.filter(([p]) => p.key === LAST_SYNC_KEY)).toHaveLength(0)
    })
  })

  it('uploads everything again after reconnecting another account to the same path', async () => {
    // Dropbox derives the folder from the company name alone, so a different
    // account has the same folder id and none of the files.
    const { supabase } = makeSupabase({
      connection: makeConnection({ account_email: 'new@example.com' }),
      lastSync: { ...upToDateLastSync(), account_email: 'old@example.com' },
    })

    const result = await performSync(syncParams(supabase))

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.uploadedCount).toBe(3)
    expect(result.skippedCount).toBe(0)
    expect(mockUpdateFile).not.toHaveBeenCalled()
  })

  it.each([
    ['an inline rättelse', { rattelser: [{ journal_entry_id: ENTRY.id, created_at: '2026-08-01T00:00:00Z' }] }],
    ['a dimension retag', { retags: [{ journal_entry_id: ENTRY.id, created_at: '2026-08-01T00:00:00Z' }] }],
  ])('uploads a year again after %s of its lines', async (_label, lineLogs) => {
    // Both rewrite lines without touching the entry row, so the entry's
    // updated_at alone would call the year unchanged.
    const { supabase } = makeSupabase({
      connection: makeConnection(),
      lastSync: upToDateLastSync(),
      ...lineLogs,
    })

    const result = await performSync(syncParams(supabase))

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.uploadedCount).toBe(1)
    expect(mockUpdateFile).toHaveBeenCalledTimes(1)
    expect(mockUpdateFile.mock.calls[0][1]).toBe('drive-period')
  })

  it('keeps a year whose line changes are older than its last entry update', async () => {
    const { supabase } = makeSupabase({
      connection: makeConnection(),
      lastSync: upToDateLastSync(),
      rattelser: [{ journal_entry_id: ENTRY.id, created_at: '2024-05-01T00:00:00Z' }],
    })

    const result = await performSync(syncParams(supabase))

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.uploadedCount).toBe(0)
  })

  it('updates only the changed period file, in place', async () => {
    const stale = upToDateLastSync()
    stale.files![0].fingerprint = 'v2|0||0||docs:1' // period data changed since
    const { supabase } = makeSupabase({
      connection: makeConnection(),
      lastSync: stale,
    })

    const result = await performSync(syncParams(supabase))

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.uploadedCount).toBe(1)
    expect(result.skippedCount).toBe(2)
    expect(mockUpdateFile).toHaveBeenCalledTimes(1)
    expect(mockUpdateFile.mock.calls[0][1]).toBe('drive-period')
    expect(mockUploadFile).not.toHaveBeenCalled()
  })

  it('recreates a file the user deleted in Drive', async () => {
    const stale = upToDateLastSync()
    stale.files![0].fingerprint = 'changed'
    const { supabase } = makeSupabase({
      connection: makeConnection(),
      lastSync: stale,
    })
    mockUpdateFile.mockRejectedValueOnce(new DriveFileGoneError('gone'))

    const result = await performSync(syncParams(supabase))

    expect(result.ok).toBe(true)
    expect(mockUploadFile).toHaveBeenCalledTimes(1)
    expect(mockUploadFile.mock.calls[0][2]).toBe('Arkiv 2024.zip')
  })

  it('re-uploads everything for legacy single-file last_sync records', async () => {
    const { supabase } = makeSupabase({
      connection: makeConnection(),
      lastSync: {
        at: '2026-07-01T00:00:00Z',
        folder_id: 'company-1',
        file_id: 'legacy',
        file_name: 'arkiv_full_x.zip',
        file_size_bytes: 123,
      },
    })

    const result = await performSync(syncParams(supabase))

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.uploadedCount).toBe(3)
    expect(mockUpdateFile).not.toHaveBeenCalled()
  })
})

describe('performSync size limits and document fallback', () => {
  const hugeDoc = {
    id: 'doc-huge',
    journal_entry_id: 'e-1',
    file_size_bytes: SIZE_LIMIT_BYTES,
    created_at: '2024-07-01T00:00:00Z',
  }

  it('fails with archive_too_large when a period cannot fit and fallback is off', async () => {
    const { supabase } = makeSupabase({
      connection: makeConnection(),
      docs: [hugeDoc],
    })

    const result = await performSync(syncParams(supabase))

    expect(result).toMatchObject({
      ok: false,
      reason: 'archive_too_large',
      size_limit_bytes: SIZE_LIMIT_BYTES,
    })
    expect(mockUploadFile).not.toHaveBeenCalled()
  })

  it('builds the oversized period without documents when fallback is allowed', async () => {
    const { supabase, upsert } = makeSupabase({
      connection: makeConnection(),
      docs: [hugeDoc],
    })

    const result = await performSync(
      syncParams(supabase, { allowDocumentFallback: true })
    )

    expect(result.ok).toBe(true)
    expect(mockStreamFullArchive).toHaveBeenCalledWith(
      expect.anything(),
      'company-1',
      expect.objectContaining({ scope: 'period', include_documents: false })
    )
    // Grunddata is unaffected: it still carries its (small) documents.
    expect(mockStreamBaseDataArchive).toHaveBeenCalledWith(
      expect.anything(),
      'company-1',
      expect.objectContaining({ include_documents: true })
    )
    const lastSyncSaves = upsert.mock.calls.filter(([p]) => p.key === LAST_SYNC_KEY)
    const final = lastSyncSaves[lastSyncSaves.length - 1][0].value as CloudLastSync
    const periodFile = final.files!.find((f) => f.kind === 'period')!
    expect(periodFile.included_documents).toBe(false)
    expect(periodFile.fingerprint).toContain('docs:0')
  })
})

describe('performSync folder revalidation', () => {
  it('recreates the folder hierarchy when cached folders are trashed', async () => {
    const { supabase, upsert } = makeSupabase({ connection: makeConnection() })
    mockGetFileMeta
      .mockResolvedValueOnce({ id: 'company-1', name: 'x', trashed: true })
      .mockResolvedValueOnce({ id: 'root-1', name: 'gnubok', trashed: true })
    mockEnsureFolder
      .mockResolvedValueOnce({ id: 'root-2', name: 'gnubok' })
      .mockResolvedValueOnce({ id: 'company-2', name: 'Testbolag AB (556000-0000)' })

    const result = await performSync(syncParams(supabase))

    expect(result.ok).toBe(true)
    expect(mockEnsureFolder).toHaveBeenCalledTimes(2)
    const connectionSave = upsert.mock.calls.find(([p]) => p.key === CONNECTION_KEY)
    expect(connectionSave![0].value.root_folder_id).toBe('root-2')
    expect(connectionSave![0].value.company_folder_id).toBe('company-2')
    // Uploads target the recreated company folder.
    expect(mockUploadFile.mock.calls[0][1]).toBe('company-2')
  })

  it('fills a recreated folder with every file, not only the changed ones', async () => {
    // Everything was up to date in the folder the user then trashed.
    const { supabase } = makeSupabase({
      connection: makeConnection(),
      lastSync: upToDateLastSync(),
    })
    mockGetFileMeta
      .mockResolvedValueOnce({ id: 'company-1', name: 'x', trashed: true })
      .mockResolvedValueOnce({ id: 'root-1', name: 'gnubok', trashed: false })
    mockEnsureFolder.mockResolvedValueOnce({ id: 'company-2', name: 'Testbolag AB' })

    const result = await performSync(syncParams(supabase))

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.uploadedCount).toBe(3)
    // Never written in place: the old ids are files in the trashed folder.
    expect(mockUpdateFile).not.toHaveBeenCalled()
    expect(mockUploadFile.mock.calls.every((call) => call[1] === 'company-2')).toBe(true)
  })

  it('does not touch folders when the cached company folder is alive', async () => {
    const { supabase } = makeSupabase({ connection: makeConnection() })

    const result = await performSync(syncParams(supabase))

    expect(result.ok).toBe(true)
    expect(mockGetFileMeta).toHaveBeenCalledTimes(1)
    expect(mockEnsureFolder).not.toHaveBeenCalled()
  })
})

describe('arkivFileName', () => {
  it('uses the year alone for calendar years', () => {
    expect(arkivFileName(PERIOD)).toBe('Arkiv 2024.zip')
  })

  it('uses full dates for broken fiscal years', () => {
    expect(
      arkivFileName({ id: 'p', period_start: '2024-07-01', period_end: '2025-06-30' })
    ).toBe('Arkiv 2024-07-01_2025-06-30.zip')
  })
})
