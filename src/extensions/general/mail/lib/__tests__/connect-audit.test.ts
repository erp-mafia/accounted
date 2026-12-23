/**
 * Connecting a mailbox is audited like disconnecting one: when it started
 * feeding underlag into the books and who granted it, with safe columns only.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { markNeedsReconsent, saveConnection } from '../connections'

function mockSupabase(
  options: {
    upsertError?: { message: string }
    auditError?: { message: string }
    /** The row for this mailbox before the save, as the pre-read finds it. */
    before?: { status: string; scopes: string[] | null } | null
    /** The pre-read fails. */
    beforeError?: { message: string }
  } = {},
) {
  const upserts: Array<{ row: Record<string, unknown>; options: unknown }> = []
  const updates: Array<Record<string, unknown>> = []
  const audits: Array<Record<string, unknown>> = []
  const client = {
    from(table: string) {
      if (table === 'audit_log') {
        return {
          insert: vi.fn((row: Record<string, unknown>) => {
            audits.push(row)
            return Promise.resolve({ error: options.auditError ?? null })
          }),
        }
      }
      const chain: Record<string, unknown> = {}
      chain.upsert = vi.fn((row: Record<string, unknown>, opts: unknown) => {
        upserts.push({ row, options: opts })
        return chain
      })
      chain.update = vi.fn((row: Record<string, unknown>) => {
        updates.push(row)
        return chain
      })
      chain.then = (resolve: (v: unknown) => unknown) => Promise.resolve({ error: null }).then(resolve)
      chain.select = vi.fn(() => chain)
      chain.eq = vi.fn(() => chain)
      chain.maybeSingle = vi.fn(() => Promise.resolve({ data: options.before ?? null, error: options.beforeError ?? null }))
      chain.single = vi.fn(() =>
        Promise.resolve(
          options.upsertError ? { data: null, error: options.upsertError } : { data: { id: 'conn-9' }, error: null },
        ),
      )
      return chain
    },
  }
  return { client: client as never, upserts, audits, updates }
}

const params = {
  companyId: 'co-1',
  userId: 'user-1',
  provider: 'gmail' as const,
  emailAddress: '  Ekonomi@Nordvik.se ',
  refreshToken: 'refresh-plain',
  accessToken: 'access-plain',
  expiresAt: new Date('2030-01-01T00:00:00Z'),
  scopes: ['https://www.googleapis.com/auth/gmail.readonly'],
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubEnv('MAIL_TOKEN_ENCRYPTION_KEY', '33'.repeat(32))
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('saveConnection', () => {
  it('audits who connected which mailbox, with the scopes Google granted', async () => {
    const { client, audits, upserts } = mockSupabase()

    await saveConnection(client, params)

    expect(upserts[0].options).toEqual({ onConflict: 'company_id,provider,email_address' })
    expect(audits).toHaveLength(1)
    expect(audits[0]).toMatchObject({
      user_id: 'user-1',
      company_id: 'co-1',
      action: 'INSERT',
      table_name: 'mail_connections',
      record_id: 'conn-9',
      new_state: {
        email_address: 'ekonomi@nordvik.se',
        provider: 'gmail',
        scopes: ['https://www.googleapis.com/auth/gmail.readonly'],
      },
    })
    expect(String(audits[0].description)).toContain('ekonomi@nordvik.se')
  })

  it('never copies a token into the audit trail, plain or encrypted', async () => {
    const { client, audits, upserts } = mockSupabase()

    await saveConnection(client, params)

    const stored = upserts[0].row
    const blob = JSON.stringify(audits[0])
    expect(blob).not.toContain('refresh-plain')
    expect(blob).not.toContain('access-plain')
    expect(blob).not.toContain(String(stored.encrypted_refresh_token))
    expect(blob).not.toContain('encrypted_')
    // And the row itself stores ciphertext, never the plain token.
    expect(stored.encrypted_refresh_token).not.toBe('refresh-plain')
  })

  it('writes no audit entry for a grant that could not be saved', async () => {
    const { client, audits } = mockSupabase({ upsertError: { message: 'duplicate key' } })
    await expect(saveConnection(client, params)).rejects.toThrow('duplicate key')
    expect(audits).toEqual([])
  })

  it('keeps the saved grant when only the audit entry fails', async () => {
    const { client, audits } = mockSupabase({ auditError: { message: 'audit down' } })
    await expect(saveConnection(client, params)).resolves.toEqual({ id: 'conn-9', alreadyActive: false, created: true })
    expect(audits).toHaveLength(1)
  })
})

describe('saveConnection: was this mailbox already connected?', () => {
  it('a mailbox new to the company connected something new', async () => {
    const { client } = mockSupabase({ before: null })
    expect(await saveConnection(client, params)).toEqual({ id: 'conn-9', alreadyActive: false, created: true })
  })

  it('a pre-read that failed is never taken as a mailbox new to the company', async () => {
    const { client, upserts } = mockSupabase({ before: null, beforeError: { message: 'timeout' } })
    expect(await saveConnection(client, params)).toEqual({ id: 'conn-9', alreadyActive: false, created: false })
    // The grant is saved either way.
    expect(upserts).toHaveLength(1)
  })

  it('the same working mailbox again connected nothing new, and its grant is still refreshed', async () => {
    const { client, upserts } = mockSupabase({
      before: { status: 'active', scopes: ['https://www.googleapis.com/auth/gmail.readonly'] },
    })
    expect(await saveConnection(client, params)).toEqual({ id: 'conn-9', alreadyActive: true, created: false })
    expect(upserts).toHaveLength(1)
  })

  it('a mailbox that had stopped answering is a reconnect, not one already there', async () => {
    const { client } = mockSupabase({
      before: { status: 'needs_reconsent', scopes: ['https://www.googleapis.com/auth/gmail.readonly'] },
    })
    expect(await saveConnection(client, params)).toEqual({ id: 'conn-9', alreadyActive: false, created: false })
  })

  it("lifts the reader's pause and its error: they were about the grant this one replaces", async () => {
    // The page asked for this reconnect (CONNECTOR_MAIL_RECONNECT_REQUIRED); left standing, the page would go on asking.
    const { client, upserts } = mockSupabase({
      before: { status: 'active', scopes: ['https://www.googleapis.com/auth/gmail.readonly'] },
    })
    await saveConnection(client, params)
    expect(upserts[0].row).toMatchObject({ reader_next_read_at: null, reader_last_error_code: null, reader_last_error_at: null })
  })

  it('a stored grant without the Gmail scope is a reconnect too: the page showed it as needing one', async () => {
    const { client } = mockSupabase({ before: { status: 'active', scopes: ['openid', 'email'] } })
    expect(await saveConnection(client, params)).toEqual({ id: 'conn-9', alreadyActive: false, created: false })
  })
})

describe('the watch of a grant saved again or parked', () => {
  it('is forgotten when the grant is saved again, while push is on, so the cron makes a new one', async () => {
    const off = mockSupabase()
    await saveConnection(off.client, params)
    expect(off.updates).toEqual([])
    vi.stubEnv('GMAIL_PUSH_ENABLED', '1')
    const on = mockSupabase()
    await saveConnection(on.client, params)
    expect(on.updates).toEqual([{ reader_watch_expires_at: null }])
  })

  it('is forgotten when the grant is parked, while push is on', async () => {
    const updates: Array<Record<string, unknown>> = []
    const chain: Record<string, unknown> = {}
    chain.update = vi.fn((row: Record<string, unknown>) => {
      updates.push(row)
      return chain
    })
    chain.eq = vi.fn(() => chain)
    chain.then = (resolve: (v: unknown) => unknown) => Promise.resolve({ error: null }).then(resolve)
    const client = { from: () => chain } as never
    await markNeedsReconsent(client, { id: 'conn-9', company_id: 'co-1' }, 'invalid_grant')
    expect(updates).toHaveLength(1)
    expect(updates[0]).not.toHaveProperty('reader_watch_expires_at')
    vi.stubEnv('GMAIL_PUSH_ENABLED', 'true')
    await markNeedsReconsent(client, { id: 'conn-9', company_id: 'co-1' }, 'invalid_grant')
    expect(updates.slice(1)).toEqual([
      expect.objectContaining({ status: 'needs_reconsent' }),
      { reader_watch_expires_at: null },
    ])
  })
})
