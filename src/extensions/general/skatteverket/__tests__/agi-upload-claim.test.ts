/**
 * One AGI upload at a time per period, and what a lost answer from
 * Skatteverket leaves behind (lib/agi-upload-claim.ts), through the step that
 * uses it (submitAgiUnderlag). Skatteverket is mocked; extension_data is a
 * small in-memory table that keeps its unique key, so two sends meet in it as
 * they do in the database.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../lib/declaration-prep', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/declaration-prep')>()),
  buildAgiUnderlag: vi.fn(),
  refreshAgiUnderlag: vi.fn().mockResolvedValue({ ok: true, outcome: 'unchanged' }),
}))
vi.mock('../lib/agi-client', () => ({
  agiPostUnderlag: vi.fn(),
  agiGetKontrollresultat: vi.fn().mockResolvedValue({ ok: true, data: { status: 'DONE_SUCCESS' } }),
  agiSkapaGranskningsunderlag: vi.fn(),
  agiTaBortSparadInlamning: vi.fn().mockResolvedValue({ ok: true, status: 200, data: { removed: true } }),
}))

import { createExtensionContext } from '@/lib/extensions/context-factory'
import { submitAgiUnderlag } from '../lib/agi-submit'
import { AGI_UPLOAD_UNDER_WAY_MS } from '../lib/agi-upload-claim'
import { agiPostUnderlag, agiTaBortSparadInlamning } from '../lib/agi-client'
import { SkatteverketAuthError, SkatteverketUnavailableError } from '../lib/api-client'
import { buildAgiUnderlag } from '../lib/declaration-prep'

type Row = Record<string, unknown> & { value: Record<string, unknown> }

/** extension_data: unique on (company_id, extension_id, key), filters on columns and on value->>field. */
function extensionData() {
  let rows: Row[] = []
  const from = (table: string) => {
    if (table !== 'extension_data') throw new Error(`unexpected table ${table}`)
    const filters: Array<(row: Row) => boolean> = []
    let run: () => { data: unknown; error: unknown } = () => ({ data: hit(), error: null })
    const hit = () => rows.filter((row) => filters.every((matches) => matches(row)))
    const chain = {
      select: () => chain,
      eq: (column: string, value: unknown) => {
        const field = column.split('->>')[1]
        filters.push((row) => (field ? String(row.value[field]) : row[column]) === value)
        return chain
      },
      insert: (row: Row) => {
        run = () => {
          if (rows.some((r) => r.company_id === row.company_id && r.key === row.key)) return { data: null, error: { code: '23505', message: 'duplicate key' } }
          rows.push(row)
          return { data: null, error: null }
        }
        return chain
      },
      upsert: (row: Row) => {
        run = () => {
          rows = [...rows.filter((r) => r.company_id !== row.company_id || r.key !== row.key), row]
          return { data: null, error: null }
        }
        return chain
      },
      update: (patch: Partial<Row>) => {
        run = () => ({ data: hit().map((row) => Object.assign(row, patch)), error: null })
        return chain
      },
      delete: () => {
        run = () => {
          const gone = hit()
          rows = rows.filter((row) => !gone.includes(row))
          return { data: gone, error: null }
        }
        return chain
      },
      maybeSingle: async () => {
        const { data, error } = run()
        return { data: (data as Row[])[0] ?? null, error }
      },
      then: (resolve: (answer: unknown) => unknown) => Promise.resolve(run()).then(resolve),
    }
    return chain
  }
  return { supabase: { from } as never, keys: () => rows.map((row) => row.key).sort() }
}

let db: ReturnType<typeof extensionData>

/** Send the run's underlag, as the period's AGI stands with `xml`. */
function send(xml: string, period = '202606') {
  vi.mocked(buildAgiUnderlag).mockResolvedValueOnce({ arbetsgivare: '165560000000', period, xml, periodYear: 2026, periodMonth: 6 } as never)
  const { settings } = createExtensionContext(db.supabase, 'user-1', 'company-1', 'skatteverket')
  return submitAgiUnderlag(db.supabase, 'user-1', 'company-1', settings, 'run-1')
}
const taken = (inlamningId: number) => ({ ok: true, status: 201, data: { inlamningId } }) as never
const posted = () => vi.mocked(agiPostUnderlag).mock.calls.map((call) => call[3])

const THREE = '<Skatteverket>tre</Skatteverket>'
const TWO = '<Skatteverket>två</Skatteverket>'
const lost = () => vi.mocked(agiPostUnderlag).mockRejectedValueOnce(new SkatteverketUnavailableError(new Error('timeout')))

beforeEach(() => {
  vi.clearAllMocks()
  db = extensionData()
})
afterEach(() => {
  vi.useRealTimers()
})

describe('two sends of one period at once', () => {
  it('one uploads, the other is told it is under way', async () => {
    let answer!: (value: never) => void
    vi.mocked(agiPostUnderlag).mockReturnValueOnce(new Promise((resolve) => (answer = resolve)))
    const first = send(THREE)
    await vi.waitFor(() => expect(agiPostUnderlag).toHaveBeenCalledTimes(1))
    expect(await send(TWO)).toMatchObject({ ok: false, code: 'AGI_UPLOAD_UNDER_WAY', recoverable: true, error: expect.stringContaining('2026-06') })
    answer(taken(41))
    expect(await first).toMatchObject({ ok: true, inlamningId: 41 })
    expect(posted()).toEqual([THREE])
  })

  it('the next one, once the first is answered, removes its inlämning and uploads', async () => {
    vi.mocked(agiPostUnderlag).mockResolvedValueOnce(taken(41)).mockResolvedValueOnce(taken(42))
    await send(THREE)
    expect(db.keys()).toEqual(['agi_inlamning_202606', 'agi_submission_202606'])
    expect(await send(TWO)).toMatchObject({ ok: true, inlamningId: 42 })
    expect(vi.mocked(agiTaBortSparadInlamning).mock.calls.map((call) => call[5])).toEqual([41])
  })

  it('another period is not held up', async () => {
    vi.mocked(agiPostUnderlag).mockReturnValueOnce(new Promise(() => {})).mockResolvedValueOnce(taken(42))
    void send(THREE)
    await vi.waitFor(() => expect(agiPostUnderlag).toHaveBeenCalledTimes(1))
    expect(await send(TWO, '202607')).toMatchObject({ ok: true, inlamningId: 42 })
  })
})

describe('an upload that got no answer', () => {
  it('stops a changed underlag once, with what to do, and lets the next send go', async () => {
    lost()
    await expect(send(THREE)).rejects.toBeInstanceOf(SkatteverketUnavailableError)
    const stopped = await send(TWO)
    expect(stopped).toMatchObject({ ok: false, code: 'AGI_EARLIER_UPLOAD_UNANSWERED', httpStatus: 409, recoverable: false })
    expect(stopped.ok === false && stopped.error).toContain('ta bort utkastet för 2026-06 om det finns ett')
    expect(posted()).toEqual([THREE])
    vi.mocked(agiPostUnderlag).mockResolvedValueOnce(taken(42))
    expect(await send(TWO)).toMatchObject({ ok: true, inlamningId: 42 })
  })

  it('lets the same underlag go again at once, and still stops a changed one after it', async () => {
    lost()
    await expect(send(THREE)).rejects.toThrow()
    vi.mocked(agiPostUnderlag).mockResolvedValueOnce(taken(42))
    expect(await send(THREE)).toMatchObject({ ok: true, inlamningId: 42 })
    expect(await send(TWO)).toMatchObject({ ok: false, code: 'AGI_EARLIER_UPLOAD_UNANSWERED' })
  })

  it('a request that died is one, once its time is up', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.mocked(agiPostUnderlag).mockReturnValueOnce(new Promise(() => {}))
    void send(THREE)
    await vi.waitFor(() => expect(agiPostUnderlag).toHaveBeenCalledTimes(1))
    vi.setSystemTime(Date.now() + AGI_UPLOAD_UNDER_WAY_MS - 1000)
    expect(await send(TWO)).toMatchObject({ code: 'AGI_UPLOAD_UNDER_WAY' })
    vi.setSystemTime(Date.now() + 2000)
    expect(await send(TWO)).toMatchObject({ code: 'AGI_EARLIER_UPLOAD_UNANSWERED' })
  })

  it.each([500, 502, 504])('a %i says nothing about whether the underlag was taken in', async (status) => {
    vi.mocked(agiPostUnderlag).mockResolvedValueOnce({ ok: false, status, error: 'Fel' })
    await send(THREE)
    expect(await send(TWO)).toMatchObject({ code: 'AGI_EARLIER_UPLOAD_UNANSWERED' })
  })
})

describe('an upload that was refused, or never sent, leaves nothing behind', () => {
  it.each<[string, () => unknown]>([
    ['refused by Skatteverket', () => vi.mocked(agiPostUnderlag).mockResolvedValueOnce({ ok: false, status: 400, error: 'Ogiltig XML' })],
    ['the service was down', () => vi.mocked(agiPostUnderlag).mockResolvedValueOnce({ ok: false, status: 503, error: 'Stängt' })],
    ['the sign-in had ended', () => vi.mocked(agiPostUnderlag).mockRejectedValueOnce(new SkatteverketAuthError('Logga in igen', 'SESSION_EXPIRED'))],
  ])('%s', async (_name, refuse) => {
    refuse()
    await send(THREE).catch(() => null)
    expect(db.keys()).toEqual([])
  })

  it.each<[string, () => unknown]>([
    ['the earlier inlämning could not be removed', () => vi.mocked(agiTaBortSparadInlamning).mockResolvedValueOnce({ ok: false, status: 403, error: 'Behörighet saknas' })],
    ['the removal got no answer', () => vi.mocked(agiTaBortSparadInlamning).mockRejectedValueOnce(new SkatteverketUnavailableError(new Error('timeout')))],
  ])('%s', async (_name, refuse) => {
    vi.mocked(agiPostUnderlag).mockResolvedValueOnce(taken(41))
    await send(THREE)
    refuse()
    await send(TWO).catch(() => null)
    expect(posted()).toEqual([THREE])
    expect(db.keys()).toEqual(['agi_inlamning_202606', 'agi_submission_202606'])
  })
})
