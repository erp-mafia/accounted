/**
 * Whose mailbox is it, and since when has it stopped answering.
 *
 * Vägar in lists every mailbox of the company with the person who connected
 * it ("Gmail · din", or their name) and, for one that stopped, the date it
 * stopped. Both come from the listing, never a token.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { GMAIL_READONLY_SCOPE } from '../google-oauth'
import { listConnections } from '../connections'

function connection(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    provider: 'gmail',
    email_address: `${id}@example.se`,
    scope_label: null,
    status: 'active',
    scopes: [GMAIL_READONLY_SCOPE],
    last_searched_at: '2026-12-10T08:00:00Z',
    last_error_code: null,
    last_error_at: null,
    connected_by: null,
    ...overrides,
  }
}

/** mail_connections answers `rows`; profiles answers `profiles`, or an error. */
function mockSupabase(
  rows: Array<Record<string, unknown>>,
  profiles: Array<{ id: string; full_name: string | null }> | { error: string },
) {
  const profileReads: unknown[][] = []
  const client = {
    from(table: string) {
      const chain: Record<string, unknown> = {
        select: vi.fn(() => chain),
        order: vi.fn(() => chain),
        eq: vi.fn(() => chain),
        in: vi.fn((_column: string, ids: unknown[]) => {
          profileReads.push(ids)
          return chain
        }),
        then: (resolve: (value: unknown) => unknown) => {
          if (table !== 'profiles') return Promise.resolve({ data: rows, error: null }).then(resolve)
          const answer = Array.isArray(profiles)
            ? { data: profiles, error: null }
            : { data: null, error: { message: profiles.error } }
          return Promise.resolve(answer).then(resolve)
        },
      }
      return chain
    },
  }
  return { client: client as never, profileReads }
}

beforeEach(() => vi.clearAllMocks())

describe('listConnections: the owner of each mailbox', () => {
  it('marks the asker\'s own mailbox as theirs and names a colleague\'s by their name', async () => {
    const { client, profileReads } = mockSupabase(
      [connection('mine', { connected_by: 'user-1' }), connection('anna', { connected_by: 'user-2' })],
      [
        { id: 'user-1', full_name: 'Erik Lund' },
        { id: 'user-2', full_name: '  Anna Berg ' },
      ],
    )

    const rows = await listConnections(client, 'co-1', 'user-1')

    expect(rows.map((r) => [r.id, r.ownedByYou, r.ownerName])).toEqual([
      ['mine', true, 'Erik Lund'],
      ['anna', false, 'Anna Berg'],
    ])
    // One read for every owner, each asked once.
    expect(profileReads).toEqual([['user-1', 'user-2']])
  })

  it('names nobody for a mailbox whose owner has been erased', async () => {
    const { client, profileReads } = mockSupabase([connection('orphan', { connected_by: null })], [])
    const [row] = await listConnections(client, 'co-1', 'user-1')
    expect(row).toMatchObject({ ownedByYou: false, ownerName: null })
    expect(profileReads).toEqual([])
  })

  it('still lists every mailbox when the names cannot be read', async () => {
    const { client } = mockSupabase([connection('anna', { connected_by: 'user-2' })], { error: 'boom' })
    const [row] = await listConnections(client, 'co-1', 'user-1')
    expect(row).toMatchObject({ id: 'anna', ownedByYou: false, ownerName: null })
  })

  it('marks nothing as the asker\'s when the asker is not known', async () => {
    const { client } = mockSupabase([connection('mine', { connected_by: 'user-1' })], [])
    const [row] = await listConnections(client, 'co-1')
    expect(row.ownedByYou).toBe(false)
  })
})

describe('listConnections: since when a mailbox stopped answering', () => {
  it('carries the time of the refusal that parked it', async () => {
    const { client } = mockSupabase(
      [
        connection('stopped', {
          status: 'needs_reconsent',
          last_error_code: 'invalid_grant',
          last_error_at: '2026-12-03T06:12:00Z',
        }),
      ],
      [],
    )
    const [row] = await listConnections(client, 'co-1', 'user-1')
    expect(row).toMatchObject({ status: 'needs_reconsent', lastErrorAt: '2026-12-03T06:12:00Z' })
  })

  it('gives no date for a grant that never could read Gmail: it never answered to stop', async () => {
    const { client } = mockSupabase([connection('scopeless', { scopes: ['openid'], last_error_at: '2026-11-01T00:00:00Z' })], [])
    const [row] = await listConnections(client, 'co-1', 'user-1')
    expect(row).toMatchObject({ status: 'needs_reconsent', lastErrorCode: 'scope_missing', lastErrorAt: null })
  })
})
