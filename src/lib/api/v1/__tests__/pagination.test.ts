import { describe, expect, it } from 'vitest'
import {
  DEFAULT_LIMIT,
  MAX_LIMIT,
  applyListPage,
  decodeDefaultCursor,
  encodeDefaultCursor,
  decodeChangeCursor,
  encodeChangeCursor,
  nextCursorFromPage,
  parsePaginationParams,
  parseUpdatedSince,
} from '../pagination'

describe('parsePaginationParams', () => {
  it('returns defaults when no params present', () => {
    const url = new URL('https://example.com/v1/x')
    expect(parsePaginationParams(url)).toEqual({ limit: DEFAULT_LIMIT, cursor: null })
  })

  it('parses limit and clamps to MAX_LIMIT', () => {
    const url = new URL('https://example.com/v1/x?limit=999')
    expect(parsePaginationParams(url).limit).toBe(MAX_LIMIT)
  })

  it('floors limit to default for non-numeric input', () => {
    const url = new URL('https://example.com/v1/x?limit=abc')
    expect(parsePaginationParams(url).limit).toBe(DEFAULT_LIMIT)
  })

  it('treats limit=0 as invalid → DEFAULT_LIMIT', () => {
    const url = new URL('https://example.com/v1/x?limit=0')
    expect(parsePaginationParams(url).limit).toBe(DEFAULT_LIMIT)
  })

  it('returns the cursor verbatim when supplied', () => {
    const url = new URL('https://example.com/v1/x?cursor=abc123')
    expect(parsePaginationParams(url).cursor).toBe('abc123')
  })
})

describe('default cursor encode/decode', () => {
  it('round-trips a row', () => {
    const row = { id: '8fd5b1f4-1234-1234-1234-1234567890ab', created_at: '2026-05-12T16:00:00Z' }
    const cur = encodeDefaultCursor(row)
    expect(cur).not.toBeNull()
    expect(decodeDefaultCursor(cur)).toEqual({ ts: row.created_at, id: row.id })
  })

  it('returns null for null input', () => {
    expect(encodeDefaultCursor(null)).toBeNull()
  })

  it('returns null when decoding a malformed cursor', () => {
    expect(decodeDefaultCursor('not-base64-or-json')).toBeNull()
    expect(decodeDefaultCursor('')).toBeNull()
    expect(decodeDefaultCursor(null)).toBeNull()
  })

  it('returns null when decoding a JSON object missing fields', () => {
    const cursor = Buffer.from(JSON.stringify({ foo: 'bar' })).toString('base64url')
    expect(decodeDefaultCursor(cursor)).toBeNull()
  })
})

describe('nextCursorFromPage', () => {
  const ID_A = '11111111-1111-1111-1111-111111111111'
  const ID_B = '22222222-2222-2222-2222-222222222222'
  const ID_C = '33333333-3333-3333-3333-333333333333'
  const row = (id: string, ts: string) => ({ id, created_at: ts })

  it('returns null when the page is not full', () => {
    const rows = [
      row(ID_A, '2026-01-01T00:00:00Z'),
      row(ID_B, '2026-01-02T00:00:00Z'),
    ]
    expect(nextCursorFromPage(rows, 5)).toBeNull()
  })

  it('returns a cursor when there are more rows than the limit', () => {
    const rows = [
      row(ID_A, '2026-01-01T00:00:00Z'),
      row(ID_B, '2026-01-02T00:00:00Z'),
      row(ID_C, '2026-01-03T00:00:00Z'),
    ]
    const cursor = nextCursorFromPage(rows, 2)
    expect(cursor).not.toBeNull()
    // The cursor is the LAST row of the trimmed page (rows[limit - 1]), never
    // rows[limit]: routes paginate with strictly-greater/less predicates, so
    // encoding the first row of the next page would skip it at the boundary.
    expect(decodeDefaultCursor(cursor)).toEqual({ ts: '2026-01-02T00:00:00Z', id: ID_B })
  })

  it('with limit=1 the cursor is the single returned row, so the next page starts at row 2', () => {
    const rows = [
      row(ID_A, '2026-01-01T00:00:00Z'),
      row(ID_B, '2026-01-02T00:00:00Z'),
    ]
    const cursor = nextCursorFromPage(rows, 1)
    expect(decodeDefaultCursor(cursor)).toEqual({ ts: '2026-01-01T00:00:00Z', id: ID_A })
  })
})

describe('decodeDefaultCursor: strict format validation', () => {
  const validId = '8fd5b1f4-1234-1234-1234-1234567890ab'
  const validTs = '2026-05-12T16:00:00Z'

  const cursorFor = (payload: object): string =>
    Buffer.from(JSON.stringify(payload)).toString('base64url')

  it('rejects a cursor whose ts is a date-only string', () => {
    const cur = cursorFor({ ts: '2026-05-12', id: validId })
    expect(decodeDefaultCursor(cur)).toBeNull()
  })

  it('rejects a cursor whose id is not a UUID', () => {
    const cur = cursorFor({ ts: validTs, id: 'not-a-uuid' })
    expect(decodeDefaultCursor(cur)).toBeNull()
  })

  it('rejects a cursor with a SQL-injection-shaped ts value', () => {
    const cur = cursorFor({ ts: "'); drop table api_keys; --", id: validId })
    expect(decodeDefaultCursor(cur)).toBeNull()
  })

  it('accepts a well-formed cursor', () => {
    const cur = cursorFor({ ts: validTs, id: validId })
    expect(decodeDefaultCursor(cur)).toEqual({ ts: validTs, id: validId })
  })

  it('accepts ts with timezone offset and fractional seconds', () => {
    const ts = '2026-05-12T16:00:00.123+02:00'
    const cur = cursorFor({ ts, id: validId })
    expect(decodeDefaultCursor(cur)).toEqual({ ts, id: validId })
  })
})

describe('parseUpdatedSince', () => {
  it('is null when absent', () => {
    expect(parseUpdatedSince(new URL('https://example.com/v1/x'))).toEqual({ ok: true, value: null })
  })

  it('rejects an empty value: a lost watermark, not a request for the default list', () => {
    expect(parseUpdatedSince(new URL('https://example.com/v1/x?updated_since=')).ok).toBe(false)
  })

  it('rejects a well-shaped timestamp Postgres would refuse', () => {
    for (const ts of ['2026-02-30T10:00:00Z', '2025-02-29T10:00:00Z', '2026-11-22T10:00:00+16:00', '0000-01-01T00:00:00Z']) {
      const url = new URL('https://example.com/v1/x')
      url.searchParams.set('updated_since', ts)
      expect({ ts, ok: parseUpdatedSince(url).ok }).toEqual({ ts, ok: false })
    }
  })

  it('accepts a leap day and the far past', () => {
    for (const ts of ['2024-02-29T10:00:00Z', '0001-01-01T00:00:00Z']) {
      const url = new URL('https://example.com/v1/x')
      url.searchParams.set('updated_since', ts)
      expect(parseUpdatedSince(url)).toEqual({ ok: true, value: ts })
    }
  })

  it('accepts an ISO 8601 timestamp with Z or an offset', () => {
    const z = parseUpdatedSince(new URL('https://example.com/v1/x?updated_since=2026-11-22T10:00:00Z'))
    expect(z).toEqual({ ok: true, value: '2026-11-22T10:00:00Z' })
    const offset = new URL('https://example.com/v1/x')
    offset.searchParams.set('updated_since', '2026-11-22T11:00:00.123456+01:00')
    expect(parseUpdatedSince(offset)).toEqual({ ok: true, value: '2026-11-22T11:00:00.123456+01:00' })
  })

  it('rejects a date without a time and free text, rather than falling back to the default order', () => {
    expect(parseUpdatedSince(new URL('https://example.com/v1/x?updated_since=2026-11-22')).ok).toBe(false)
    expect(parseUpdatedSince(new URL('https://example.com/v1/x?updated_since=yesterday')).ok).toBe(false)
  })
})

describe('change cursor encode/decode', () => {
  const row = { id: '8fd5b1f4-1234-1234-1234-1234567890ab', updated_at: '2026-11-22T10:00:00.123456+00:00' }

  it('round-trips a row', () => {
    expect(decodeChangeCursor(encodeChangeCursor(row))).toEqual({ ts: row.updated_at, id: row.id })
  })

  it('returns null for null input and malformed cursors', () => {
    expect(encodeChangeCursor(null)).toBeNull()
    expect(decodeChangeCursor('not-a-cursor')).toBeNull()
    expect(decodeChangeCursor(null)).toBeNull()
  })

  it('discards a cursor whose timestamp has the right shape but does not exist', () => {
    const cursorFor = (payload: object): string => Buffer.from(JSON.stringify(payload)).toString('base64url')
    for (const ts of [
      '2026-02-30T10:00:00Z',
      '2026-13-01T10:00:00Z',
      '2026-11-22T24:00:00Z',
      '2026-11-22T10:60:00Z',
      '2026-11-22T10:00:00+16:00',
      '2026-11-22T10:00:00+0060',
      '0000-01-01T00:00:00Z',
    ]) {
      expect({ ts, change: decodeChangeCursor(cursorFor({ k: 'u', ts, id: row.id })) }).toEqual({ ts, change: null })
      expect({ ts, created: decodeDefaultCursor(cursorFor({ ts, id: row.id })) }).toEqual({ ts, created: null })
    }
  })

  it('keeps the offset forms a cursor may carry: Z, +HH:MM and +HHMM', () => {
    const cursorFor = (payload: object): string => Buffer.from(JSON.stringify(payload)).toString('base64url')
    for (const ts of ['2024-02-29T23:59:59.999999Z', '2026-11-22T10:00:00.123456+01:00', '2026-11-22T10:00:00-0530']) {
      expect(decodeChangeCursor(cursorFor({ k: 'u', ts, id: row.id }))).toEqual({ ts, id: row.id })
      expect(decodeDefaultCursor(cursorFor({ ts, id: row.id }))).toEqual({ ts, id: row.id })
    }
  })

  it('never reads one cursor kind as the other', () => {
    const created = encodeDefaultCursor({ id: row.id, created_at: '2026-05-12T16:00:00Z' })
    expect(decodeChangeCursor(created)).toBeNull()
    expect(decodeDefaultCursor(encodeChangeCursor(row))).toBeNull()
  })
})

describe('applyListPage: change feed', () => {
  interface RecordingQuery {
    gte(column: string, value: string): RecordingQuery
    or(filters: string): RecordingQuery
    order(column: string, options: { ascending: boolean }): RecordingQuery
  }

  function recordingQuery(calls: string[]): RecordingQuery {
    const q: RecordingQuery = {
      gte(column, value) {
        calls.push(`gte ${column} ${value}`)
        return q
      },
      or(filters) {
        calls.push(`or ${filters}`)
        return q
      },
      order(column, options) {
        calls.push(`order ${column} ${options.ascending ? 'asc' : 'desc'}`)
        return q
      },
    }
    return q
  }

  const since = '2026-11-01T00:00:00Z'
  const row = { id: '8fd5b1f4-1234-1234-1234-1234567890ab', updated_at: '2026-11-22T10:00:00.123456+00:00' }

  it('starts at the watermark on the first page', () => {
    const calls: string[] = []
    applyListPage(recordingQuery(calls), { updatedSince: since, cursor: null, createdAscending: false })
    expect(calls).toEqual([`gte updated_at ${since}`, 'order updated_at asc', 'order id asc'])
  })

  it('bounds a later page at the cursor with a plain gte, so the index scan starts there, beside the exact keyset', () => {
    const calls: string[] = []
    applyListPage(recordingQuery(calls), { updatedSince: since, cursor: encodeChangeCursor(row), createdAscending: false })
    expect(calls).toEqual([
      `gte updated_at ${since}`,
      `gte updated_at ${row.updated_at}`,
      `or updated_at.gt.${row.updated_at},and(updated_at.eq.${row.updated_at},id.gt.${row.id})`,
      'order updated_at asc',
      'order id asc',
    ])
  })
})
