/**
 * The mail reader's state on a mailbox: only a mailbox whose owner consented
 * is read, every statement names the company, the claim is the attempt, the
 * door's handled mails are looked up in one query (one more when the receipt
 * hunt met one first), and a pause is written only over the grant the run
 * used.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'

vi.mock('../connections', () => ({
  SCOPE_MISSING: 'scope_missing',
  listActiveConnections: vi.fn(),
  findConnectionOwner: vi.fn(),
  markNeedsReconsent: vi.fn(),
  // The real rule: a Gmail grant whose scopes leave out gmail.readonly.
  grantLacksMailScope: (row: { provider: string; scopes?: string[] | null }) =>
    row.provider === 'gmail' && !!row.scopes?.length && !row.scopes.includes('https://www.googleapis.com/auth/gmail.readonly'),
}))

import { receivedMailHistoryId, receivedMailKey } from '@/lib/intake/received-mail'
import { findConnectionOwner, listActiveConnections, markNeedsReconsent, type MailConnectionRow } from '../connections'
import {
  claimMailbox,
  clearReaderWatch,
  companyOwnerIds,
  completeBackfill,
  oldestOpenFiscalYearStart,
  saveNewMailRead,
  saveReadPosition,
  restartBackfill,
  startBackfill,
  handledMessageIds,
  listAllReadableMailboxes,
  listReadableMailboxes,
  liveWatchElsewhere,
  markPushed,
  PUSH_MARK_STALE_MS,
  pushStates,
  pushTargets,
  readerStatusOf,
  readerWatchOf,
  recordReadFailure,
  recordReadWait,
  saveReaderWatch,
  setReaderConsent,
} from '../mail-reader-state'

const COMPANY = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'

interface Call {
  table: string
  ops: Array<[string, ...unknown[]]>
}

/** A client whose every chain records its calls and answers `answer(call)`. */
function client(answer: (call: Call) => { data: unknown; error: unknown }) {
  const calls: Call[] = []
  const supabase = {
    from(table: string) {
      const call: Call = { table, ops: [] }
      calls.push(call)
      const chain: Record<string, unknown> = {}
      for (const op of ['select', 'update', 'insert', 'eq', 'neq', 'in', 'not', 'is', 'lt', 'lte', 'gt', 'limit', 'maybeSingle', 'order', 'range']) {
        chain[op] = (...args: unknown[]) => {
          call.ops.push([op, ...args])
          return chain
        }
      }
      chain.then = (resolve: (v: unknown) => unknown) => Promise.resolve(answer(call)).then(resolve)
      return chain
    },
  }
  return { supabase: supabase as unknown as SupabaseClient, calls }
}

function connection(id: string, provider: 'gmail' | 'microsoft' = 'gmail'): MailConnectionRow {
  return {
    id,
    company_id: COMPANY,
    provider,
    email_address: `${id}@foretaget.example`,
    encrypted_refresh_token: `enc-${id}`,
    encrypted_access_token: null,
    access_token_expires_at: null,
    scope_label: null,
    status: 'active',
  }
}

/** Who connected the test mailboxes: the person whose consent reader_consented_at is. */
const OWNER = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'

/**
 * company_members as live companies answer it: every user asked about is a
 * member of every company asked about, except the `gone` pairs
 * (`company:user`), removed or in an archived company.
 */
function members(call: Call, gone: string[] = []) {
  const companies = call.ops.find((op) => op[0] === 'in' && op[1] === 'company_id')?.[2] as string[]
  const users = call.ops.find((op) => op[0] === 'in' && op[1] === 'user_id')?.[2] as string[]
  const rows = companies.flatMap((c) => users.map((u) => ({ company_id: c, user_id: u })))
  return { data: rows.filter((r) => !gone.includes(`${r.company_id}:${r.user_id}`)), error: null }
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('listReadableMailboxes', () => {
  it('reads only Gmail mailboxes whose owner consented to scheduled reading', async () => {
    vi.mocked(listActiveConnections).mockResolvedValue([connection('m-yes'), connection('m-no'), connection('m-ms', 'microsoft')])
    const { supabase, calls } = client((call) =>
      call.table === 'company_members'
        ? members(call)
        : {
            data: [
              { id: 'm-yes', connected_by: OWNER, reader_consented_at: '2026-12-01T10:00:00Z', reader_cursor: 'c-1', reader_last_read_at: null, reader_last_attempt_at: null, reader_next_read_at: null, reader_failures: { x1: 2, bad: 'n' }, reader_newest_filed_at: null },
              // A row the filter let through without a consent is still left out.
              { id: 'm-no', connected_by: OWNER, reader_consented_at: null, reader_cursor: null, reader_last_read_at: null, reader_last_attempt_at: null, reader_next_read_at: null, reader_failures: {}, reader_newest_filed_at: null },
            ],
            error: null,
          },
    )
    const boxes = await listReadableMailboxes(supabase, COMPANY)
    expect(boxes.map((b) => b.connection.id)).toEqual(['m-yes'])
    expect(boxes[0]).toMatchObject({ cursor: 'c-1', failures: { x1: 2 } })
    expect(calls[0].ops).toEqual(
      expect.arrayContaining([
        ['eq', 'company_id', COMPANY],
        ['in', 'id', ['m-yes', 'm-no']],
        ['not', 'reader_consented_at', 'is', null],
      ]),
    )
  })

  it('reads the end of the watch only when asked to, so with push off it reads the columns it always read', async () => {
    vi.mocked(listActiveConnections).mockResolvedValue([connection('m-yes')])
    const row = { id: 'm-yes', connected_by: OWNER, reader_consented_at: '2026-12-01T10:00:00Z', reader_cursor: null, reader_last_read_at: null, reader_last_attempt_at: null, reader_next_read_at: null, reader_failures: {}, reader_newest_filed_at: null, reader_watch_expires_at: '2026-12-20T10:00:00Z', reader_last_push_at: '2026-12-17T09:00:00Z', reader_push_pending_at: null }
    const { supabase, calls } = client((call) => (call.table === 'company_members' ? members(call) : { data: [row], error: null }))
    const [plain] = await listReadableMailboxes(supabase, COMPANY)
    const states = calls.filter((c) => c.table === 'mail_connections')
    const plainSelect = String(states[0].ops.find((op) => op[0] === 'select')?.[1])
    for (const column of ['reader_watch_expires_at', 'reader_last_push_at', 'reader_push_pending_at']) expect(plainSelect).not.toContain(column)
    expect('watchExpiresAt' in plain || 'lastPushAt' in plain || 'pushPendingAt' in plain).toBe(false)
    const [watched] = await listReadableMailboxes(supabase, COMPANY, { withWatch: true })
    const watchSelect = String(calls.filter((c) => c.table === 'mail_connections')[1].ops.find((op) => op[0] === 'select')?.[1])
    for (const column of ['reader_watch_expires_at', 'reader_last_push_at', 'reader_push_pending_at']) expect(watchSelect).toContain(column)
    expect(watched).toMatchObject({ watchExpiresAt: '2026-12-20T10:00:00Z', lastPushAt: '2026-12-17T09:00:00Z', pushPendingAt: null })
  })

  it('leaves out a mailbox whose connector is no longer a member of the live company, or is unknown', async () => {
    const LEFT = '11111111-1111-4111-8111-111111111111'
    vi.mocked(listActiveConnections).mockResolvedValue([connection('m-member'), connection('m-removed'), connection('m-nobody')])
    const state = { reader_consented_at: '2026-12-01T10:00:00Z', reader_cursor: null, reader_last_read_at: null, reader_last_attempt_at: null, reader_next_read_at: null, reader_failures: {}, reader_newest_filed_at: null }
    const { supabase, calls } = client((call) =>
      call.table === 'company_members'
        ? members(call, [`${COMPANY}:${LEFT}`])
        : {
            data: [
              { id: 'm-member', connected_by: OWNER, ...state },
              // Removed from the company: they can no longer turn the reading off here.
              { id: 'm-removed', connected_by: LEFT, ...state },
              // The account that connected it is gone (connected_by set null).
              { id: 'm-nobody', connected_by: null, ...state },
            ],
            error: null,
          },
    )
    const boxes = await listReadableMailboxes(supabase, COMPANY)
    expect(boxes.map((b) => b.connection.id)).toEqual(['m-member'])
    const membership = calls.find((c) => c.table === 'company_members')!
    expect(membership.ops).toEqual(
      expect.arrayContaining([
        ['in', 'company_id', [COMPANY]],
        ['in', 'user_id', [OWNER, LEFT]],
        ['is', 'companies.archived_at', null],
      ]),
    )
  })

  it('reads no state at all for a company without a usable Gmail grant', async () => {
    vi.mocked(listActiveConnections).mockResolvedValue([])
    const { supabase, calls } = client(() => ({ data: [], error: null }))
    await expect(listReadableMailboxes(supabase, COMPANY)).resolves.toEqual([])
    expect(calls).toEqual([])
  })
})

describe('claimMailbox', () => {
  it('claims only a free lease of the company\'s mailbox, and records the attempt', async () => {
    const now = Date.parse('2026-12-16T12:00:00Z')
    const { supabase, calls } = client(() => ({ data: [{ id: 'm1' }], error: null }))
    await expect(claimMailbox(supabase, connection('m1'), now)).resolves.toBe('2026-12-16T12:06:00.000Z')
    expect(calls[0].ops).toEqual([
      ['update', { reader_lease_until: '2026-12-16T12:06:00.000Z', reader_last_attempt_at: '2026-12-16T12:00:00.000Z' }],
      ['eq', 'id', 'm1'],
      ['eq', 'company_id', COMPANY],
      ['lte', 'reader_lease_until', '2026-12-16T12:00:00.000Z'],
      ['select', 'id'],
    ])
  })

  it('answers null while another run holds it', async () => {
    const { supabase } = client(() => ({ data: [], error: null }))
    await expect(claimMailbox(supabase, connection('m1'), Date.now())).resolves.toBeNull()
  })

  it('claims a mailbox listed before its catch-up began only while none has: what the run read of it is the old position', async () => {
    const { supabase, calls } = client(() => ({ data: [], error: null }))
    await claimMailbox(supabase, connection('m1'), Date.now(), { catchUpDue: true })
    expect(calls[0].ops).toContainEqual(['is', 'backfill_from', null])
  })
})

describe('handledMessageIds', () => {
  const arrivalsRead = (ids: string[]): Call => ({
    table: 'arrivals',
    ops: [
      ['select', 'source_ref, fetched_by'],
      ['eq', 'company_id', COMPANY],
      ['eq', 'source', 'mailbox'],
      ['in', 'source_ref', ids],
    ],
  })

  it('counts the reader\'s own arrivals of the company among the ids, in one query', async () => {
    const { supabase, calls } = client(() => ({ data: [{ source_ref: 'g2', fetched_by: { type: 'cron', label: 'mailbox-reader' } }], error: null }))
    await expect(handledMessageIds(supabase, COMPANY, ['g1', 'g2'])).resolves.toEqual(new Set(['g2']))
    expect(calls).toEqual([arrivalsRead(['g1', 'g2'])])
  })

  it('counts a mail the receipt hunt met first only once the reader has filed it', async () => {
    // The hunt took one attachment of each and never the mail: the reader files it, as it already did g3.
    const event = (id: string) => receivedMailHistoryId(receivedMailKey('mailbox', id))
    const { supabase, calls } = client((call) => ({
      data:
        call.table === 'arrivals'
          ? ['g2', 'g3'].map((source_ref) => ({ source_ref, fetched_by: { type: 'system', label: 'receipt-hunt' } }))
          : [{ aggregate_id: event('g3') }],
      error: null,
    }))
    await expect(handledMessageIds(supabase, COMPANY, ['g1', 'g2', 'g3'])).resolves.toEqual(new Set(['g3']))
    expect(calls).toEqual([
      arrivalsRead(['g1', 'g2', 'g3']),
      {
        table: 'processing_history',
        ops: [
          ['select', 'aggregate_id'],
          ['eq', 'company_id', COMPANY],
          ['eq', 'aggregate_type', 'System'],
          ['in', 'aggregate_id', [event('g2'), event('g3')]],
          ['eq', 'event_type', 'InboundMailReceived'],
          ['neq', 'payload->>outcome', 'rate_limited'],
        ],
      },
    ])
  })

  it('reads no page on a failed lookup: a mail it cannot tell is handled would be filed again', async () => {
    const down = { data: null, error: { message: 'down' } }
    await expect(handledMessageIds(client(() => down).supabase, COMPANY, ['g1'])).rejects.toThrow('arrivals read failed: down')
    const { supabase } = client((call) =>
      call.table === 'arrivals' ? { data: [{ source_ref: 'g1', fetched_by: { type: 'system', label: 'receipt-hunt' } }], error: null } : down,
    )
    await expect(handledMessageIds(supabase, COMPANY, ['g1'])).rejects.toThrow('filings read failed: down')
  })

  it('asks nothing for no ids', async () => {
    const { supabase, calls } = client(() => ({ data: [], error: null }))
    await expect(handledMessageIds(supabase, COMPANY, [])).resolves.toEqual(new Set())
    expect(calls).toEqual([])
  })
})

describe('recordReadFailure', () => {
  it('writes a pause only over the grant the run used, and never where the reader starts again', async () => {
    const { supabase, calls } = client(() => ({ data: null, error: null }))
    await recordReadFailure(supabase, connection('m1'), {
      code: 'CONNECTOR_MAIL_MAILBOX_NOT_FOUND',
      now: Date.parse('2026-12-16T12:00:00Z'),
      nextReadAt: Date.parse('2026-12-17T12:00:00Z'),
      failures: {},
      pageFiled: ['g1'],
      onlyForGrant: 'enc-m1',
    })
    expect(calls[0].ops).toEqual([
      [
        'update',
        {
          reader_last_error_code: 'CONNECTOR_MAIL_MAILBOX_NOT_FOUND',
          reader_last_error_at: '2026-12-16T12:00:00.000Z',
          reader_next_read_at: '2026-12-17T12:00:00.000Z',
          reader_failures: {},
          reader_page_filed: ['g1'],
        },
      ],
      ['eq', 'id', 'm1'],
      ['eq', 'company_id', COMPANY],
      ['eq', 'encrypted_refresh_token', 'enc-m1'],
    ])
  })
})

describe('readerStatusOf', () => {
  it('reads the reader\'s state of the company\'s mailboxes by id', async () => {
    const { supabase, calls } = client(() => ({
      data: [
        { id: 'm1', reader_consented_at: '2026-12-01T10:00:00Z', reader_last_read_at: '2026-12-16T11:45:00Z', reader_last_error_code: null, reader_next_read_at: null, backfill_from: '2025-07-17', backfill_completed_at: '2026-12-02T00:00:00Z' },
        { id: 'm2', reader_consented_at: '2026-12-21T21:19:00Z', reader_last_read_at: null, reader_last_error_code: 'CONNECTOR_RATE_LIMITED', reader_next_read_at: null, backfill_from: '2025-07-17', backfill_completed_at: null },
      ],
      error: null,
    }))
    const status = await readerStatusOf(supabase, COMPANY, ['m1', 'm2'])
    expect(status.get('m1')).toEqual({ consentedAt: '2026-12-01T10:00:00Z', lastReadAt: '2026-12-16T11:45:00Z', lastErrorCode: null, nextReadAt: null, catchUpFrom: null })
    // A catch-up still under way names the day it reads from.
    expect(status.get('m2')).toMatchObject({ lastErrorCode: 'CONNECTOR_RATE_LIMITED', catchUpFrom: '2025-07-17' })
    expect(calls[0].ops).toEqual(expect.arrayContaining([['eq', 'company_id', COMPANY], ['in', 'id', ['m1', 'm2']]]))
  })
})

describe('setReaderConsent', () => {
  const NOW = Date.parse('2026-12-16T12:00:00Z')

  it('lets the person who connected the mailbox give the consent, in the company, and notes it in the audit log', async () => {
    vi.mocked(findConnectionOwner).mockResolvedValue({ connectedBy: 'user-1' })
    const { supabase, calls } = client((call) => ({ data: call.table === 'mail_connections' ? [{ email_address: 'a@b.example' }] : null, error: null }))
    await expect(setReaderConsent(supabase, { companyId: COMPANY, connectionId: 'm1', userId: 'user-1', on: true, now: NOW })).resolves.toBe('ok')
    expect(calls[0].ops).toEqual([
      ['update', { reader_consented_at: '2026-12-16T12:00:00.000Z' }],
      ['eq', 'id', 'm1'],
      ['eq', 'company_id', COMPANY],
      ['eq', 'connected_by', 'user-1'],
      ['select', 'email_address'],
    ])
    expect(calls[1].table).toBe('audit_log')
  })

  it('takes the consent back by clearing it', async () => {
    vi.mocked(findConnectionOwner).mockResolvedValue({ connectedBy: 'user-1' })
    const { supabase, calls } = client((call) => ({ data: call.table === 'mail_connections' ? [{ email_address: 'a@b.example' }] : null, error: null }))
    await setReaderConsent(supabase, { companyId: COMPANY, connectionId: 'm1', userId: 'user-1', on: false, now: NOW })
    expect(calls[0].ops[0]).toEqual(['update', { reader_consented_at: null }])
  })

  it('refuses anyone but the person who connected it, and a mailbox the company does not have, writing nothing', async () => {
    vi.mocked(findConnectionOwner).mockResolvedValueOnce({ connectedBy: 'user-2' }).mockResolvedValueOnce(null)
    const { supabase, calls } = client(() => ({ data: [], error: null }))
    await expect(setReaderConsent(supabase, { companyId: COMPANY, connectionId: 'm1', userId: 'user-1', on: true, now: NOW })).resolves.toBe('not_owner')
    await expect(setReaderConsent(supabase, { companyId: COMPANY, connectionId: 'm9', userId: 'user-1', on: true, now: NOW })).resolves.toBe('not_found')
    expect(calls).toEqual([])
  })
})

describe('listAllReadableMailboxes (every company)', () => {
  const READONLY = 'https://www.googleapis.com/auth/gmail.readonly'
  const state = { connected_by: OWNER, reader_consented_at: '2026-12-18T07:00:00Z', reader_cursor: null, reader_last_read_at: null, reader_last_attempt_at: '2026-12-18T07:15:00Z', reader_next_read_at: null, reader_failures: {}, reader_newest_filed_at: null, reader_page_filed: null }
  const row = (id: string, companyId: string, over: Record<string, unknown> = {}) => ({
    ...connection(id),
    company_id: companyId,
    scopes: [READONLY],
    updated_at: '2026-12-18T07:00:00Z',
    ...state,
    ...over,
  })

  it('reads the consented, active Gmail grants of every company in one paged read, not company by company', async () => {
    const OTHER = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
    const { supabase, calls } = client((call) => (call.table === 'company_members' ? members(call) : { data: [row('m1', COMPANY), row('m2', OTHER)], error: null }))
    const boxes = await listAllReadableMailboxes(supabase)
    expect(listActiveConnections).not.toHaveBeenCalled()
    // One read of the mailboxes, one of whether their connectors are still members.
    expect(calls.map((c) => c.table)).toEqual(['mail_connections', 'company_members'])
    expect(calls[0].ops).toEqual(
      expect.arrayContaining([
        ['eq', 'provider', 'gmail'],
        ['eq', 'status', 'active'],
        ['not', 'reader_consented_at', 'is', null],
        ['order', 'id', { ascending: true }],
        ['range', 0, expect.any(Number)],
      ]),
    )
    expect(calls[0].ops.some((op) => op[0] === 'eq' && op[1] === 'company_id')).toBe(false)
    expect(boxes.map((b) => [b.connection.id, b.connection.company_id, b.lastAttemptAt])).toEqual([
      ['m1', COMPANY, '2026-12-18T07:15:00Z'],
      ['m2', OTHER, '2026-12-18T07:15:00Z'],
    ])
    // The grant as a read needs it, without the columns only the listing used.
    expect(boxes[0].connection).not.toHaveProperty('scopes')
    expect(boxes[0]).not.toHaveProperty('watchExpiresAt')
  })

  it('parks a grant without the Gmail scope instead of reading it, as a company\'s own list does', async () => {
    const { supabase } = client((call) => (call.table === 'company_members' ? members(call) : { data: [row('m1', COMPANY, { scopes: ['openid'] }), row('m2', COMPANY)], error: null }))
    const boxes = await listAllReadableMailboxes(supabase)
    expect(boxes.map((b) => b.connection.id)).toEqual(['m2'])
    expect(markNeedsReconsent).toHaveBeenCalledWith(supabase, expect.objectContaining({ id: 'm1' }), 'scope_missing', { updatedAt: '2026-12-18T07:00:00Z' })
  })

  it('leaves out the mailboxes whose connector left their company, or whose company is archived, company by company', async () => {
    const OTHER = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
    // OWNER is still a member of COMPANY, but was removed from OTHER (or OTHER is archived).
    const { supabase } = client((call) =>
      call.table === 'company_members' ? members(call, [`${OTHER}:${OWNER}`]) : { data: [row('m1', COMPANY), row('m2', OTHER)], error: null },
    )
    const boxes = await listAllReadableMailboxes(supabase)
    expect(boxes.map((b) => b.connection.id)).toEqual(['m1'])
  })

  it('answers the push state only when asked to', async () => {
    const { supabase } = client((call) =>
      call.table === 'company_members'
        ? members(call)
        : { data: [row('m1', COMPANY, { reader_watch_expires_at: '2026-12-24T00:00:00Z', reader_last_push_at: null, reader_push_pending_at: null })], error: null },
    )
    const [watched] = await listAllReadableMailboxes(supabase, { withWatch: true })
    expect(watched).toMatchObject({ watchExpiresAt: '2026-12-24T00:00:00Z', lastPushAt: null, pushPendingAt: null })
    const [plain] = await listAllReadableMailboxes(supabase)
    expect('watchExpiresAt' in plain || 'lastPushAt' in plain || 'pushPendingAt' in plain).toBe(false)
  })
})

describe('companyOwnerIds', () => {
  it('reads the owners of many companies in a few reads, leaving out archived companies and those without an owner', async () => {
    const ids = Array.from({ length: 150 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`)
    const { supabase, calls } = client((call) => {
      const asked = call.ops.find((op) => op[0] === 'in')?.[2] as string[]
      return { data: asked.map((id, i) => ({ id, created_by: i === 0 ? null : `owner-${id.slice(-3)}` })), error: null }
    })
    const owners = await companyOwnerIds(supabase, [...ids, ids[0]])
    expect(calls).toHaveLength(2)
    expect(calls[0].ops).toEqual([
      ['select', 'id, created_by'],
      ['in', 'id', ids.slice(0, 100)],
      ['is', 'archived_at', null],
    ])
    expect((calls[1].ops[1][2] as string[]).length).toBe(50)
    expect(owners.has(ids[0])).toBe(false)
    expect(owners.get(ids[1])).toBe('owner-001')
    expect(owners.size).toBe(148)
  })

  it('reads nothing for no company', async () => {
    const { supabase, calls } = client(() => ({ data: [], error: null }))
    await expect(companyOwnerIds(supabase, [])).resolves.toEqual(new Map())
    expect(calls).toEqual([])
  })
})

describe('the watch state', () => {
  const NOW_MS = Date.parse('2026-12-17T12:00:00Z')

  it('finds the consented, active Gmail mailboxes of an address in the switched-on companies only, case aside', async () => {
    const { supabase, calls } = client((call) => (call.table === 'company_members' ? members(call) : { data: [{ id: 'm1', company_id: COMPANY, connected_by: OWNER }], error: null }))
    await expect(pushTargets(supabase, ' Ekonomi@Foretaget.Example ', [COMPANY])).resolves.toEqual([{ id: 'm1', companyId: COMPANY }])
    expect(calls[0].ops).toEqual([
      ['select', 'id, company_id, connected_by'],
      ['in', 'company_id', [COMPANY]],
      ['eq', 'provider', 'gmail'],
      ['eq', 'status', 'active'],
      ['eq', 'email_address', 'ekonomi@foretaget.example'],
      ['not', 'reader_consented_at', 'is', null],
    ])
  })

  it('with every company switched on, finds the address\'s consented mailboxes in any company', async () => {
    const { supabase, calls } = client((call) => (call.table === 'company_members' ? members(call) : { data: [{ id: 'm1', company_id: COMPANY, connected_by: OWNER }], error: null }))
    await expect(pushTargets(supabase, 'Ekonomi@Foretaget.Example', 'all')).resolves.toEqual([{ id: 'm1', companyId: COMPANY }])
    expect(calls[0].ops).toEqual([
      ['select', 'id, company_id, connected_by'],
      ['eq', 'provider', 'gmail'],
      ['eq', 'status', 'active'],
      ['eq', 'email_address', 'ekonomi@foretaget.example'],
      ['not', 'reader_consented_at', 'is', null],
    ])
  })

  it('leaves out an announced mailbox whose connector is no longer a member of its live company', async () => {
    const OTHER = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
    const { supabase } = client((call) =>
      call.table === 'company_members'
        ? members(call, [`${OTHER}:${OWNER}`])
        : { data: [{ id: 'm1', company_id: COMPANY, connected_by: OWNER }, { id: 'm2', company_id: OTHER, connected_by: OWNER }], error: null },
    )
    await expect(pushTargets(supabase, 'ekonomi@foretaget.example', 'all')).resolves.toEqual([{ id: 'm1', companyId: COMPANY }])
  })

  it('asks nothing for an address when no company is switched on', async () => {
    const { supabase, calls } = client(() => ({ data: [], error: null }))
    await expect(pushTargets(supabase, 'a@b.example', [])).resolves.toEqual([])
    expect(calls).toEqual([])
  })

  it('keeps the end of a watch only while the consent stands, within the company', async () => {
    const { supabase, calls } = client(() => ({ data: null, error: null }))
    await saveReaderWatch(supabase, connection('m1'), '2026-12-24T12:00:00.000Z')
    expect(calls[0].ops).toEqual([
      ['update', { reader_watch_expires_at: '2026-12-24T12:00:00.000Z' }],
      ['eq', 'id', 'm1'],
      ['eq', 'company_id', COMPANY],
      ['not', 'reader_consented_at', 'is', null],
    ])
    await clearReaderWatch(supabase, connection('m1'))
    expect(calls[1].ops).toEqual([
      ['update', { reader_watch_expires_at: null }],
      ['eq', 'id', 'm1'],
      ['eq', 'company_id', COMPANY],
    ])
  })

  it('reads a mailbox\'s grant, consent and watch end within the company', async () => {
    const row = { ...connection('m1'), reader_consented_at: '2026-12-01T10:00:00Z', reader_watch_expires_at: '2026-12-20T00:00:00Z' }
    const { supabase, calls } = client(() => ({ data: row, error: null }))
    await expect(readerWatchOf(supabase, COMPANY, 'm1')).resolves.toEqual({ connection: connection('m1'), consented: true, watchExpiresAt: '2026-12-20T00:00:00Z' })
    expect(calls[0].ops).toEqual(expect.arrayContaining([['eq', 'id', 'm1'], ['eq', 'company_id', COMPANY], ['maybeSingle']]))
  })

  it('looks for a live watch of the same account in any company, other than this mailbox', async () => {
    const { supabase, calls } = client(() => ({ data: [{ id: 'm2' }], error: null }))
    await expect(liveWatchElsewhere(supabase, connection('m1'), NOW_MS)).resolves.toBe(true)
    expect(calls[0].ops).toEqual([
      ['select', 'id'],
      ['eq', 'provider', 'gmail'],
      ['eq', 'status', 'active'],
      ['eq', 'email_address', 'm1@foretaget.example'],
      ['neq', 'id', 'm1'],
      ['not', 'reader_consented_at', 'is', null],
      ['gt', 'reader_watch_expires_at', '2026-12-17T12:00:00.000Z'],
      ['limit', 1],
    ])
    const none = client(() => ({ data: [], error: null }))
    await expect(liveWatchElsewhere(none.supabase, connection('m1'), NOW_MS)).resolves.toBe(false)
  })
})

describe('push marks', () => {
  const NOW_MS = Date.parse('2026-12-17T12:00:00Z')
  const targets = [
    { id: 'm1', companyId: COMPANY },
    { id: 'm2', companyId: COMPANY },
  ]

  it('records every announced mailbox, and marks only those without a live mark: the announcement owns those reads', async () => {
    // m2 had no mark; m1's mark is an abandoned one, taken over.
    const { supabase, calls } = client((call) => ({
      data: call.ops.some((op) => op[0] === 'is') ? [{ id: 'm2' }] : call.ops.some((op) => op[0] === 'lt') ? [{ id: 'm1' }] : null,
      error: null,
    }))
    await expect(markPushed(supabase, targets, NOW_MS)).resolves.toEqual(new Set(['m1', 'm2']))
    expect(calls[0].ops).toEqual([
      ['update', { reader_last_push_at: '2026-12-17T12:00:00.000Z' }],
      ['in', 'id', ['m1', 'm2']],
      ['in', 'company_id', [COMPANY]],
    ])
    expect(calls[1].ops).toEqual([
      ['update', { reader_push_pending_at: '2026-12-17T12:00:00.000Z' }],
      ['in', 'id', ['m1', 'm2']],
      ['in', 'company_id', [COMPANY]],
      ['is', 'reader_push_pending_at', null],
      ['select', 'id'],
    ])
    expect(calls[2].ops).toEqual([
      ['update', { reader_push_pending_at: '2026-12-17T12:00:00.000Z' }],
      ['in', 'id', ['m1', 'm2']],
      ['in', 'company_id', [COMPANY]],
      ['lt', 'reader_push_pending_at', new Date(NOW_MS - PUSH_MARK_STALE_MS).toISOString()],
      ['select', 'id'],
    ])
  })

  it('asks nothing for no mailbox', async () => {
    const { supabase, calls } = client(() => ({ data: [], error: null }))
    await expect(markPushed(supabase, [], NOW_MS)).resolves.toEqual(new Set())
    expect(calls).toEqual([])
  })

  it('reads the mark, the last claim, the lease and the wait of the announced mailboxes, within their companies', async () => {
    const row = { id: 'm1', reader_push_pending_at: '2026-12-17T11:59:00Z', reader_last_attempt_at: null, reader_lease_until: '1970-01-01T00:00:00Z', reader_next_read_at: null }
    const { supabase, calls } = client(() => ({ data: [row], error: null }))
    const states = await pushStates(supabase, targets)
    expect(states.get('m1')).toEqual({ pendingAt: '2026-12-17T11:59:00Z', lastAttemptAt: null, leaseUntil: '1970-01-01T00:00:00Z', nextReadAt: null })
    expect(calls[0].ops).toEqual(expect.arrayContaining([['in', 'id', ['m1', 'm2']], ['in', 'company_id', [COMPANY]]]))
  })

  it('a claim with push on clears the mark it covers, in the same conditional update; without, it writes no push column', async () => {
    const { supabase, calls } = client(() => ({ data: [{ id: 'm1' }], error: null }))
    await claimMailbox(supabase, connection('m1'), NOW_MS, { clearPushMark: true })
    expect(calls[0].ops[0]).toEqual(['update', expect.objectContaining({ reader_push_pending_at: null })])
    await claimMailbox(supabase, connection('m1'), NOW_MS)
    expect(calls[1].ops[0][1]).not.toHaveProperty('reader_push_pending_at')
  })
})

describe('recordReadWait', () => {
  it('writes when the read may go on and what its held answer came to, and never where the reader starts again', async () => {
    const { supabase, calls } = client(() => ({ data: null, error: null }))
    await recordReadWait(supabase, connection('m1'), { nextReadAt: Date.parse('2026-12-16T12:01:00Z'), failures: { g2: 1 }, pageFiled: ['g1'] })
    await recordReadWait(supabase, connection('m1'), { nextReadAt: null, failures: {}, pageFiled: [] })
    expect(calls.map((c) => c.ops)).toEqual([
      [
        ['update', { reader_next_read_at: '2026-12-16T12:01:00.000Z', reader_failures: { g2: 1 }, reader_page_filed: ['g1'] }],
        ['eq', 'id', 'm1'],
        ['eq', 'company_id', COMPANY],
      ],
      [
        ['update', { reader_next_read_at: null, reader_failures: {}, reader_page_filed: [] }],
        ['eq', 'id', 'm1'],
        ['eq', 'company_id', COMPANY],
      ],
    ])
    const failed = client(() => ({ data: null, error: { message: 'down' } }))
    await expect(recordReadWait(failed.supabase, connection('m1'), { nextReadAt: null, failures: {}, pageFiled: [] })).rejects.toThrow('wait record failed')
  })
})

describe('the catch-up state', () => {
  it("reads the first day of the company's oldest open fiscal year, and takes a failed read for no answer", async () => {
    const { supabase, calls } = client(() => ({ data: [{ period_start: '2025-07-01' }], error: null }))
    expect(await oldestOpenFiscalYearStart(supabase, COMPANY)).toBe('2025-07-01')
    expect(calls[0].table).toBe('fiscal_periods')
    expect(calls[0].ops).toContainEqual(['eq', 'company_id', COMPANY])
    expect(calls[0].ops).toContainEqual(['eq', 'is_closed', false])
    expect(calls[0].ops).toContainEqual(['order', 'period_start', { ascending: true }])
    const failed = client(() => ({ data: null, error: { message: 'down' } }))
    await expect(oldestOpenFiscalYearStart(failed.supabase, COMPANY)).rejects.toThrow('fiscal year read failed')
    const none = client(() => ({ data: [], error: null }))
    expect(await oldestOpenFiscalYearStart(none.supabase, COMPANY)).toBeNull()
  })

  it('begins once: the first day set, the cursor and the held answer let go, only where none began', async () => {
    const { supabase, calls } = client(() => ({ data: [{ id: 'm-1' }], error: null }))
    expect(await startBackfill(supabase, connection('m-1'), '2026-01-01')).toBe(true)
    expect(calls[0].ops[0]).toEqual(['update', { backfill_from: '2026-01-01', reader_cursor: null, reader_page_filed: [], reader_failures: {} }])
    expect(calls[0].ops).toContainEqual(['eq', 'company_id', COMPANY])
    expect(calls[0].ops).toContainEqual(['is', 'backfill_from', null])
    const already = client(() => ({ data: [], error: null }))
    expect(await startBackfill(already.supabase, connection('m-1'), '2026-01-01')).toBe(false)
  })

  it('goes on from a day when Connect refused the cursor: a catch-up again, the attempts and the held answer kept', async () => {
    const { supabase, calls } = client(() => ({ data: null, error: null }))
    await restartBackfill(supabase, connection('m-1'), '2026-12-03')
    expect(calls[0].ops).toEqual([
      ['update', { reader_cursor: null, backfill_from: '2026-12-03', backfill_completed_at: null }],
      ['eq', 'id', 'm-1'],
      ['eq', 'company_id', COMPANY],
    ])
  })

  it("records a new mail read before a mailbox is caught up without touching its stream's position, mark or held answer", async () => {
    const { supabase, calls } = client(() => ({ data: null, error: null }))
    await saveNewMailRead(supabase, connection('m-1'), { now: Date.parse('2026-12-21T12:00:00Z'), failures: { g1: 3 } })
    expect(calls[0].ops[0]).toEqual([
      'update',
      {
        reader_last_read_at: '2026-12-21T12:00:00.000Z',
        reader_last_error_code: null,
        reader_last_error_at: null,
        reader_next_read_at: null,
        reader_failures: { g1: 3 },
      },
    ])
    expect(calls[0].ops).toContainEqual(['eq', 'company_id', COMPANY])
  })

  it('stores a position with the attempts at the new mail that wait for it', async () => {
    const { supabase, calls } = client(() => ({ data: null, error: null }))
    const now = Date.parse('2026-12-21T12:00:00Z')
    await saveReadPosition(supabase, connection('m-1'), { cursor: 'c-2', now, newestFiledAt: '2026-12-20T08:00:00Z', failures: { g1: 3 } })
    expect(calls[0].ops[0]).toEqual([
      'update',
      {
        reader_cursor: 'c-2',
        reader_last_read_at: '2026-12-21T12:00:00.000Z',
        reader_last_error_code: null,
        reader_last_error_at: null,
        reader_next_read_at: null,
        reader_failures: { g1: 3 },
        reader_newest_filed_at: '2026-12-20T08:00:00Z',
        reader_page_filed: [],
      },
    ])
    expect(calls[0].ops).toContainEqual(['eq', 'company_id', COMPANY])
  })

  it('is done once', async () => {
    const { supabase, calls } = client(() => ({ data: null, error: null }))
    await completeBackfill(supabase, connection('m-1'), Date.parse('2026-12-21T12:00:00Z'))
    expect(calls[0].ops[0]).toEqual(['update', { backfill_completed_at: '2026-12-21T12:00:00.000Z' }])
    expect(calls[0].ops).toContainEqual(['is', 'backfill_completed_at', null])
  })
})
