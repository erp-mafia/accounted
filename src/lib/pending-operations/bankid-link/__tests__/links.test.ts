/**
 * A proposal's BankID link: a token nobody can make without the server's
 * secret, naming one proposal and its expiry, valid at least 72 hours and the
 * same all day; handed to the agent when it stages and whenever it lists,
 * without a write. The link's row is made the first time its token is opened.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'

vi.mock('@/lib/email/brand-sender', () => ({ getBaseUrlForCompany: vi.fn(async () => 'https://app.example.se') }))

import { bankIdApprovalLinks, bankIdLinkStagingTool, ensureBankIdLink, resolveBankIdLink, servesBankIdLink, type BankIdLinkRow } from '../links'
import { bankIdLinkExpiry, bankIdLinkToken, bankIdLinkUrl, readBankIdLinkToken } from '../token'

const COMPANY_ID = '11111111-1111-4111-8111-111111111111'
const OP_ID = '33333333-3333-4333-8333-333333333333'
const LINK_ID = '44444444-4444-4444-8444-444444444444'
const NOW = Date.parse('2026-12-08T10:00:00Z')

function row(overrides: Partial<BankIdLinkRow> = {}): BankIdLinkRow {
  return {
    id: LINK_ID,
    company_id: COMPANY_ID,
    pending_operation_id: OP_ID,
    expires_at: '2026-12-10T10:00:00.000Z',
    created_at: '2026-12-07T10:00:00.000Z',
    bankid_session_id: null,
    bankid_session_started_at: null,
    bankid_decision: null,
    last_error_code: null,
    decided_at: null,
    decision: null,
    decided_by: null,
    outcome: null,
    outcome_code: null,
    ...overrides,
  }
}

beforeEach(() => {
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'test-service-role-secret')
})

const EXPIRES = '2026-12-10T10:00:00.000Z'
const TOKEN_SUBJECT = { pending_operation_id: OP_ID, expires_at: EXPIRES }

describe('the token', () => {
  it('names its proposal and expiry, and verifies only for them', () => {
    const token = bankIdLinkToken(TOKEN_SUBJECT)
    expect(readBankIdLinkToken(token)).toEqual({ ok: true, operationId: OP_ID, expiresAt: EXPIRES })
    // The database's text form of the expiry does not matter, the instant does.
    expect(bankIdLinkToken({ pending_operation_id: OP_ID, expires_at: '2026-12-10T10:00:00+00:00' })).toBe(token)
    const [id, expiry, mac] = token.split('.')
    const later = (Date.parse(EXPIRES) + 3_600_000).toString(36)
    expect(readBankIdLinkToken(`${id}.${later}.${mac}`)).toEqual({ ok: false, reason: 'mismatch' })
    expect(readBankIdLinkToken(`33333333-3333-4333-8333-333333333334.${expiry}.${mac}`)).toEqual({ ok: false, reason: 'mismatch' })
    expect(readBankIdLinkToken(`${id}.${expiry}.${'A'.repeat(43)}`)).toEqual({ ok: false, reason: 'mismatch' })
  })

  it('cannot be made without the server secret, and changes with it', () => {
    const token = bankIdLinkToken(TOKEN_SUBJECT)
    vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'another-secret')
    expect(readBankIdLinkToken(token)).toEqual({ ok: false, reason: 'mismatch' })
    vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', '')
    expect(() => bankIdLinkToken(TOKEN_SUBJECT)).toThrow()
  })

  it('refuses anything that is not a token shape', () => {
    const [id, expiry, mac] = bankIdLinkToken(TOKEN_SUBJECT).split('.')
    for (const bad of ['', OP_ID, `${id}.${mac}`, `${id}.${expiry}.short`, `not-a-uuid.${expiry}.${mac}`, `${id}.${expiry}.${mac}/x`, `${id}.ZZ.${mac}`, `${id}.0.${mac}`]) {
      expect(readBankIdLinkToken(bad)).toEqual({ ok: false, reason: 'invalid_format' })
    }
  })

  it('works at least 72 hours and is the same link all day', () => {
    expect(bankIdLinkExpiry(Date.parse('2026-12-08T00:00:00Z'))).toBe('2026-12-12T00:00:00.000Z')
    expect(bankIdLinkExpiry(Date.parse('2026-12-08T10:00:00Z'))).toBe('2026-12-12T00:00:00.000Z')
    expect(bankIdLinkExpiry(Date.parse('2026-12-08T23:59:59.999Z'))).toBe('2026-12-12T00:00:00.000Z')
    expect(bankIdLinkExpiry(Date.parse('2026-12-09T00:00:00Z'))).toBe('2026-12-13T00:00:00.000Z')
  })

  it('builds the page URL on the company base URL', () => {
    expect(bankIdLinkUrl('https://byra.example.se/', 'abc.def')).toBe('https://byra.example.se/godkann/abc.def')
  })
})

describe('servesBankIdLink', () => {
  it('serves a supplier\'s new bank details and payments to an account nobody confirmed, nothing else', () => {
    expect(servesBankIdLink('confirm_supplier_payee')).toBe(true)
    expect(servesBankIdLink('approve_payment_orders_new_payee')).toBe(true)
    for (const type of ['create_voucher', 'create_grant', 'open_collection_case', 'approve_payment_orders', 'sign_payment_orders', '', null, undefined]) {
      expect(servesBankIdLink(type)).toBe(false)
    }
  })

  it('names the tool that stages each type it serves, whose scope decides which keys are handed the link', () => {
    expect(bankIdLinkStagingTool('confirm_supplier_payee')).toBe('gnubok_confirm_supplier_payee')
    expect(bankIdLinkStagingTool('approve_payment_orders_new_payee')).toBe('gnubok_request_payment_approval')
    for (const type of ['approve_payment_orders', 'create_voucher', '', null, undefined]) expect(bankIdLinkStagingTool(type)).toBeNull()
  })
})

function writesOf(db: ReturnType<typeof createTableMockSupabase>) {
  return db.calls.filter((c) => ['insert', 'update', 'upsert', 'delete'].includes(c.method))
}

describe('ensureBankIdLink', () => {
  it('hands out today\'s link for a pending proposal, writing nothing', async () => {
    const db = createTableMockSupabase({ pending_operations: { data: { status: 'pending' } } })
    const link = await ensureBankIdLink(db.supabase as never, { companyId: COMPANY_ID, operationId: OP_ID, operationType: 'confirm_supplier_payee', now: NOW })
    expect(link).toEqual({
      url: `https://app.example.se/godkann/${bankIdLinkToken({ pending_operation_id: OP_ID, expires_at: '2026-12-12T00:00:00.000Z' })}`,
      expires_at: '2026-12-12T00:00:00.000Z',
    })
    // Later the same day: the same link.
    const again = await ensureBankIdLink(db.supabase as never, { companyId: COMPANY_ID, operationId: OP_ID, operationType: 'confirm_supplier_payee', now: NOW + 5 * 3_600_000 })
    expect(again).toEqual(link)
    expect(writesOf(db)).toEqual([])
  })

  it('hands out none for another type or a proposal no longer pending', async () => {
    const pending = createTableMockSupabase({ pending_operations: { data: { status: 'pending' } } })
    expect(await ensureBankIdLink(pending.supabase as never, { companyId: COMPANY_ID, operationId: OP_ID, operationType: 'create_voucher', now: NOW })).toBeNull()
    const done = createTableMockSupabase({ pending_operations: { data: { status: 'committed' } } })
    expect(await ensureBankIdLink(done.supabase as never, { companyId: COMPANY_ID, operationId: OP_ID, operationType: 'confirm_supplier_payee', now: NOW })).toBeNull()
  })
})

describe('bankIdApprovalLinks', () => {
  it('links only the pending proposals a link serves', async () => {
    const links = await bankIdApprovalLinks(
      [
        { id: OP_ID, company_id: COMPANY_ID, operation_type: 'confirm_supplier_payee', status: 'pending' },
        { id: 'committed-op', company_id: COMPANY_ID, operation_type: 'confirm_supplier_payee', status: 'committed' },
        { id: 'voucher-op', company_id: COMPANY_ID, operation_type: 'create_voucher', status: 'pending' },
      ],
      NOW,
    )
    expect([...links.keys()]).toEqual([OP_ID])
    expect(links.get(OP_ID)!.expires_at).toBe('2026-12-12T00:00:00.000Z')
  })
})

describe('resolveBankIdLink', () => {
  const TOKEN = () => bankIdLinkToken(TOKEN_SUBJECT)

  function resolving(options: { link?: BankIdLinkRow | null; operation?: Record<string, unknown> | null; archivedAt?: string | null; insert?: { data?: unknown; error?: unknown } } = {}) {
    const inserted: Array<Record<string, unknown>> = []
    let reads = 0
    const db = createTableMockSupabase({
      pending_operations: { data: options.operation === undefined ? { company_id: COMPANY_ID, operation_type: 'confirm_supplier_payee' } : options.operation },
      companies: { data: { archived_at: options.archivedAt ?? null } },
      pending_operation_bankid_links: (calls) => {
        const insert = calls.find((c) => c.method === 'insert')
        if (insert) {
          inserted.push(insert.args[0] as Record<string, unknown>)
          return options.insert ?? { data: row({ expires_at: EXPIRES }) }
        }
        reads += 1
        // After a refused insert (a race), the row the other request made.
        if (options.insert?.error && reads > 1) return { data: row({ expires_at: EXPIRES }) }
        return { data: options.link ?? null }
      },
    })
    return { client: db.supabase as never, inserted }
  }

  it('makes the link\'s row the first time its token is opened', async () => {
    const { client, inserted } = resolving()
    expect(await resolveBankIdLink(client, TOKEN(), NOW)).toEqual({ ok: true, link: row({ expires_at: EXPIRES }) })
    expect(inserted).toEqual([{ company_id: COMPANY_ID, pending_operation_id: OP_ID, expires_at: EXPIRES }])
  })

  it('reads the row it made when the token is opened again', async () => {
    const existing = row({ expires_at: EXPIRES, bankid_session_id: 'session-1' })
    const { client, inserted } = resolving({ link: existing })
    expect(await resolveBankIdLink(client, TOKEN(), NOW)).toEqual({ ok: true, link: existing })
    expect(inserted).toEqual([])
  })

  it('reads the row another request made at the same moment', async () => {
    const { client } = resolving({ insert: { error: { code: '23505', message: 'duplicate key' } } })
    expect(await resolveBankIdLink(client, TOKEN(), NOW)).toEqual({ ok: true, link: row({ expires_at: EXPIRES }) })
  })

  it('refuses a token whose expiry the database clock has already passed', async () => {
    const { client } = resolving({ insert: { error: { code: '23514', message: 'check constraint' } } })
    expect(await resolveBankIdLink(client, TOKEN(), NOW)).toEqual({ ok: false, reason: 'expired' })
  })

  it.each([
    ['a malformed token', 'garbage', 'invalid_format'],
    ['a forged token', `${OP_ID}.${Date.parse(EXPIRES).toString(36)}.${'A'.repeat(43)}`, 'mismatch'],
  ] as const)('refuses %s, making no row', async (_case, token, reason) => {
    const { client, inserted } = resolving()
    expect(await resolveBankIdLink(client, token, NOW)).toEqual({ ok: false, reason })
    expect(inserted).toEqual([])
  })

  it('refuses an expired link, making no row', async () => {
    const { client, inserted } = resolving()
    const expired = bankIdLinkToken({ pending_operation_id: OP_ID, expires_at: '2026-12-08T09:00:00.000Z' })
    expect(await resolveBankIdLink(client, expired, NOW)).toEqual({ ok: false, reason: 'expired' })
    expect(inserted).toEqual([])
  })

  it('refuses a proposal that does not exist or that no link serves', async () => {
    expect(await resolveBankIdLink(resolving({ operation: null }).client, TOKEN(), NOW)).toEqual({ ok: false, reason: 'not_found' })
    expect(await resolveBankIdLink(resolving({ operation: { company_id: COMPANY_ID, operation_type: 'create_voucher' } }).client, TOKEN(), NOW)).toEqual({ ok: false, reason: 'not_found' })
  })

  it('refuses the link of an archived company', async () => {
    expect(await resolveBankIdLink(resolving({ archivedAt: '2026-12-01T00:00:00Z' }).client, TOKEN(), NOW)).toEqual({ ok: false, reason: 'company_archived' })
  })
})
