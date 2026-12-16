/**
 * The mail reader's state on a mailbox: only a mailbox whose owner consented
 * is read, every statement names the company, the claim is the attempt, the
 * door's handled mails are looked up in one query, and a pause is written
 * only over the grant the run used.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'

vi.mock('../connections', () => ({ listActiveConnections: vi.fn() }))

import { listActiveConnections, type MailConnectionRow } from '../connections'
import {
  claimMailbox,
  handledMessageIds,
  listReadableMailboxes,
  recordReadFailure,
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
      for (const op of ['select', 'update', 'eq', 'in', 'not', 'lte']) {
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

beforeEach(() => {
  vi.clearAllMocks()
})

describe('listReadableMailboxes', () => {
  it('reads only Gmail mailboxes whose owner consented to scheduled reading', async () => {
    vi.mocked(listActiveConnections).mockResolvedValue([connection('m-yes'), connection('m-no'), connection('m-ms', 'microsoft')])
    const { supabase, calls } = client(() => ({
      data: [
        { id: 'm-yes', reader_consented_at: '2026-12-01T10:00:00Z', reader_cursor: 'c-1', reader_last_read_at: null, reader_last_attempt_at: null, reader_next_read_at: null, reader_failures: { x1: 2, bad: 'n' }, reader_newest_filed_at: null },
        // A row the filter let through without a consent is still left out.
        { id: 'm-no', reader_consented_at: null, reader_cursor: null, reader_last_read_at: null, reader_last_attempt_at: null, reader_next_read_at: null, reader_failures: {}, reader_newest_filed_at: null },
      ],
      error: null,
    }))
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
})

describe('handledMessageIds', () => {
  it('finds the mailbox door\'s arrivals of the company among the ids, in one query', async () => {
    const { supabase, calls } = client(() => ({ data: [{ source_ref: 'g2' }], error: null }))
    await expect(handledMessageIds(supabase, COMPANY, ['g1', 'g2'])).resolves.toEqual(new Set(['g2']))
    expect(calls).toHaveLength(1)
    expect(calls[0]).toEqual({
      table: 'arrivals',
      ops: [
        ['select', 'source_ref'],
        ['eq', 'company_id', COMPANY],
        ['eq', 'source', 'mailbox'],
        ['in', 'source_ref', ['g1', 'g2']],
      ],
    })
  })

  it('asks nothing for no ids', async () => {
    const { supabase, calls } = client(() => ({ data: [], error: null }))
    await expect(handledMessageIds(supabase, COMPANY, [])).resolves.toEqual(new Set())
    expect(calls).toEqual([])
  })
})

describe('recordReadFailure', () => {
  it('writes a pause only over the grant the run used', async () => {
    const { supabase, calls } = client(() => ({ data: null, error: null }))
    await recordReadFailure(supabase, connection('m1'), {
      code: 'CONNECTOR_MAIL_MAILBOX_NOT_FOUND',
      now: Date.parse('2026-12-16T12:00:00Z'),
      nextReadAt: Date.parse('2026-12-17T12:00:00Z'),
      failures: {},
      newestFiledAt: null,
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
          reader_newest_filed_at: null,
        },
      ],
      ['eq', 'id', 'm1'],
      ['eq', 'company_id', COMPANY],
      ['eq', 'encrypted_refresh_token', 'enc-m1'],
    ])
  })
})
