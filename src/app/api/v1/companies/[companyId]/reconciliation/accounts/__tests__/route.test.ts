/**
 * Tests for the account-keyed reconciliation v1 routes:
 *   GET    .../reconciliation/accounts
 *   GET    .../reconciliation/accounts/{accountKey}
 *   GET    .../reconciliation/accounts/{accountKey}/items
 *   POST   .../reconciliation/accounts/{accountKey}/links
 *   DELETE .../reconciliation/accounts/{accountKey}/links/{linkId}
 *   POST   .../reconciliation/accounts/{accountKey}/items/{itemId}/ignore
 *
 * Exercises the real withApiV1 wrapper (auth, scope, company membership,
 * idempotency, dry-run) with the service layer mocked.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

beforeAll(() => {
  if (process.env.NODE_ENV !== 'test') throw new Error('NODE_ENV=test required')
  process.env.NEXT_PUBLIC_SUPABASE_URL ||= 'http://localhost:54321'
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||= 'test-anon-key'
})

vi.mock('@/lib/auth/api-keys', async () => {
  const actual = await vi.importActual<typeof import('@/lib/auth/api-keys')>('@/lib/auth/api-keys')
  return { ...actual, validateApiKey: vi.fn(), createServiceClientNoCookies: vi.fn() }
})
vi.mock('@supabase/supabase-js', async () => {
  const actual = await vi.importActual<typeof import('@supabase/supabase-js')>('@supabase/supabase-js')
  return { ...actual, createClient: vi.fn().mockReturnValue({}) }
})

const { listAccountsMock, statusMock, itemsMock, matchMock, unmatchMock, unmatchedTogetherMock, ignoreMock } = vi.hoisted(() => ({
  listAccountsMock: vi.fn(),
  statusMock: vi.fn(),
  itemsMock: vi.fn(),
  matchMock: vi.fn(),
  unmatchMock: vi.fn(),
  unmatchedTogetherMock: vi.fn(),
  ignoreMock: vi.fn(),
}))

vi.mock('@/lib/reconciliation/service', () => ({
  readReconciliationAccounts: listAccountsMock,
  getAccountStatus: statusMock,
}))
vi.mock('@/lib/reconciliation/items', async () => {
  const actual = await vi.importActual<typeof import('@/lib/reconciliation/items')>('@/lib/reconciliation/items')
  return { ...actual, listAccountItems: itemsMock }
})
vi.mock('@/lib/reconciliation/actions', async () => {
  const actual = await vi.importActual<typeof import('@/lib/reconciliation/actions')>('@/lib/reconciliation/actions')
  return {
    // Pure: the real refusal-to-code rule the routes answer with.
    reconciliationRefusalCode: actual.reconciliationRefusalCode,
    matchPairs: matchMock,
    unmatchLink: unmatchMock,
    unmatchedTogether: unmatchedTogetherMock,
    setItemIgnored: ignoreMock,
  }
})

import { validateApiKey, createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { SkattekontoLinkError } from '@/lib/skatteverket/skattekonto-link'
import { GET as listGET } from '../route'
import { GET as statusGET } from '../[accountKey]/route'
import { GET as itemsGET } from '../[accountKey]/items/route'
import { POST as linksPOST } from '../[accountKey]/links/route'
import { DELETE as linkDELETE } from '../[accountKey]/links/[linkId]/route'
import { POST as ignorePOST } from '../[accountKey]/items/[itemId]/ignore/route'

const mockValidate = validateApiKey as ReturnType<typeof vi.fn>
const mockServiceClient = createServiceClientNoCookies as ReturnType<typeof vi.fn>

type MockResult = { data?: unknown; error?: unknown }
function makeFlexibleSupabase(byTable: Record<string, MockResult | MockResult[]>) {
  const queues = new Map<string, MockResult[]>()
  for (const [t, val] of Object.entries(byTable)) queues.set(t, Array.isArray(val) ? [...val] : [val])
  const buildChain = (table: string): unknown => {
    const handler: ProxyHandler<object> = {
      get(_target, prop) {
        if (prop === 'then') {
          return (resolve: (v: unknown) => void) => {
            const q = queues.get(table)
            const next = q && q.length > 1 ? q.shift()! : (q?.[0] ?? { data: null, error: null })
            resolve(next)
          }
        }
        return (..._args: unknown[]) => buildChain(table)
      },
    }
    return new Proxy({}, handler)
  }
  return { from: vi.fn((table: string) => buildChain(table)) }
}

const COMPANY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const CASH = '11111111-1111-4111-8111-111111111111'
const ROW = '22222222-2222-4222-8222-222222222222'
const ENTRY = '33333333-3333-4333-8333-333333333333'
const BASE = `http://localhost/api/v1/companies/${COMPANY_ID}/reconciliation/accounts`

function req(url: string, init: { method?: string; body?: unknown; idem?: boolean; dryRun?: boolean } = {}): Request {
  const headers: Record<string, string> = {
    Authorization: 'Bearer test-fixture-not-a-real-key',
    'Content-Type': 'application/json',
  }
  if (init.idem !== false && init.method && init.method !== 'GET') headers['Idempotency-Key'] = `idem-${Math.random().toString(36).slice(2)}-aaaa-4abc-8def-1234567890ab`
  if (init.dryRun) headers['X-Dry-Run'] = 'true'
  return new Request(url, {
    method: init.method ?? 'GET',
    headers,
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
  })
}

function authOk(scopes: string[]) {
  mockValidate.mockResolvedValue({
    valid: true,
    userId: 'user-1',
    keyId: 'key-1',
    keyName: 'Test key',
    scopes,
    mode: 'live',
  })
}

// Dynamic-route params for the handlers under test; `never` keeps each
// handler's own params type while letting one helper serve all of them.
const params = (extra: Record<string, string> = {}) =>
  ({ params: Promise.resolve({ companyId: COMPANY_ID, ...extra }) }) as never

describe('v1 reconciliation accounts', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockServiceClient.mockReturnValue(
      makeFlexibleSupabase({
        company_members: { data: { role: 'owner' } },
        idempotency_keys: { data: null },
      }),
    )
    listAccountsMock.mockResolvedValue({ accounts: [{ account_key: 'skattekonto', kind: 'skattekonto' }], failed_reads: [] })
    statusMock.mockResolvedValue({ account_key: 'skattekonto', kind: 'skattekonto', items: { proposed: [] }, bridge: [] })
    itemsMock.mockResolvedValue({ items: [], count: 0, total_count: 0, has_more: false, older_unmatched_count: 0 })
    matchMock.mockResolvedValue({ dry_run: false, considered: 1, applied: [{ external_id: ROW, journal_entry_id: ENTRY }], skipped: [] })
    unmatchMock.mockResolvedValue({ external_id: ROW, previous_journal_entry_id: ENTRY })
    ignoreMock.mockResolvedValue({ external_id: ROW, is_ignored: true })
  })

  it('401 without a valid key', async () => {
    mockValidate.mockResolvedValue({ valid: false, error: 'invalid' })
    const res = await listGET(req(BASE), params())
    expect(res.status).toBe(401)
  })

  it('403 INSUFFICIENT_SCOPE when the key lacks reconciliation:read', async () => {
    authOk(['transactions:read'])
    const res = await listGET(req(BASE), params())
    expect(res.status).toBe(403)
  })

  it('GET accounts returns the list', async () => {
    authOk(['reconciliation:read'])
    const res = await listGET(req(`${BASE}?with_status=false`), params())
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.accounts[0].account_key).toBe('skattekonto')
    expect(body.data.failed_reads).toEqual([])
    expect(listAccountsMock).toHaveBeenCalledWith(expect.anything(), COMPANY_ID, expect.objectContaining({ withStatus: false }))
  })

  it('GET accounts names what could not be read beside the accounts that could', async () => {
    authOk(['reconciliation:read'])
    listAccountsMock.mockResolvedValue({ accounts: [{ account_key: `bank:${CASH}`, kind: 'bank', status: null }], failed_reads: ['account_status'] })
    const res = await listGET(req(BASE), params())
    expect(res.status).toBe(200)
    expect((await res.json()).data).toEqual({
      accounts: [{ account_key: `bank:${CASH}`, kind: 'bank', status: null }],
      failed_reads: ['account_status'],
    })
  })

  it('GET accounts rejects a malformed date with VALIDATION_ERROR', async () => {
    authOk(['reconciliation:read'])
    const res = await listGET(req(`${BASE}?date_from=20260101`), params())
    expect(res.status).toBe(400)
  })

  it('GET status strips the item lists and 404s an unknown account key', async () => {
    authOk(['reconciliation:read'])
    const ok = await statusGET(req(`${BASE}/skattekonto`), params({ accountKey: 'skattekonto' }))
    expect(ok.status).toBe(200)
    const body = await ok.json()
    expect(body.data.items).toBeUndefined()
    expect(body.data.bridge).toEqual([])

    const bad = await statusGET(req(`${BASE}/1930`), params({ accountKey: '1930' }))
    expect(bad.status).toBe(404)

    statusMock.mockResolvedValueOnce(null)
    const missing = await statusGET(req(`${BASE}/bank:${CASH}`), params({ accountKey: `bank:${CASH}` }))
    expect(missing.status).toBe(404)
  })

  it('GET items pages through an opaque cursor and validates the bucket', async () => {
    authOk(['reconciliation:read'])
    itemsMock.mockResolvedValue({ items: [{ item_id: ROW }], count: 1, total_count: 3, has_more: true, next_offset: 1, older_unmatched_count: 0 })
    const res = await itemsGET(req(`${BASE}/skattekonto/items?bucket=proposed&limit=1`), params({ accountKey: 'skattekonto' }))
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.next_cursor).toBeTruthy()
    expect(itemsMock).toHaveBeenCalledWith(expect.anything(), COMPANY_ID, 'skattekonto', expect.objectContaining({ bucket: 'proposed', limit: 1, offset: 0 }))

    const page2 = await itemsGET(req(`${BASE}/skattekonto/items?cursor=${body.data.next_cursor}`), params({ accountKey: 'skattekonto' }))
    expect(page2.status).toBe(200)
    expect(itemsMock).toHaveBeenLastCalledWith(expect.anything(), COMPANY_ID, 'skattekonto', expect.objectContaining({ offset: 1 }))

    const bad = await itemsGET(req(`${BASE}/skattekonto/items?bucket=nope`), params({ accountKey: 'skattekonto' }))
    expect(bad.status).toBe(400)
  })

  it('GET items says when the skattekonto is kept outside the books, and says nothing of it otherwise', async () => {
    authOk(['reconciliation:read'])
    const page = { items: [{ item_id: ROW, actions: [] }], count: 1, total_count: 1, has_more: false, older_unmatched_count: 0 }
    itemsMock.mockResolvedValue({ ...page, outside_books: { fetched_at: '2026-08-20T04:00:00.000Z' } })
    const outside = await itemsGET(req(`${BASE}/skattekonto/items`), params({ accountKey: 'skattekonto' }))
    expect(outside.status).toBe(200)
    expect((await outside.json()).data.outside_books).toEqual({ fetched_at: '2026-08-20T04:00:00.000Z' })

    itemsMock.mockResolvedValue(page)
    const inBooks = await itemsGET(req(`${BASE}/skattekonto/items`), params({ accountKey: 'skattekonto' }))
    expect((await inBooks.json()).data).not.toHaveProperty('outside_books')
  })

  it('POST links requires reconciliation:write and an Idempotency-Key, applies, and previews on dry run', async () => {
    authOk(['reconciliation:read'])
    const forbidden = await linksPOST(req(`${BASE}/skattekonto/links`, { method: 'POST', body: { use_proposals: true } }), params({ accountKey: 'skattekonto' }))
    expect(forbidden.status).toBe(403)

    authOk(['reconciliation:write'])
    const noIdem = await linksPOST(req(`${BASE}/skattekonto/links`, { method: 'POST', body: { use_proposals: true }, idem: false }), params({ accountKey: 'skattekonto' }))
    expect(noIdem.status).toBe(400)

    const invalid = await linksPOST(req(`${BASE}/skattekonto/links`, { method: 'POST', body: {} }), params({ accountKey: 'skattekonto' }))
    expect(invalid.status).toBe(400)

    const applied = await linksPOST(
      req(`${BASE}/skattekonto/links`, { method: 'POST', body: { pairs: [{ external_ids: [ROW], journal_entry_ids: [ENTRY] }] } }),
      params({ accountKey: 'skattekonto' }),
    )
    expect(applied.status).toBe(200)
    expect(matchMock).toHaveBeenCalledWith(expect.anything(), COMPANY_ID, 'user-1', 'skattekonto', expect.objectContaining({ pairs: [{ external_ids: [ROW], journal_entry_ids: [ENTRY] }] }), { dryRun: false })

    const preview = await linksPOST(
      req(`${BASE}/skattekonto/links`, { method: 'POST', body: { use_proposals: true }, dryRun: true }),
      params({ accountKey: 'skattekonto' }),
    )
    expect(preview.status).toBe(200)
    expect(preview.headers.get('X-Dry-Run')).toBe('true')
    expect(matchMock).toHaveBeenLastCalledWith(expect.anything(), COMPANY_ID, 'user-1', 'skattekonto', expect.anything(), { dryRun: true })
  })

  it('POST links accepts a bank 1:N pair with allocations and echoes allocated_amount on the applied links (#1553)', async () => {
    authOk(['reconciliation:write'])
    const cash = '55555555-5555-4555-8555-555555555555'
    const entry2 = '44444444-4444-4444-8444-444444444444'
    const pair = {
      external_ids: [ROW],
      journal_entry_ids: [ENTRY, entry2],
      allocations: [
        { journal_entry_id: ENTRY, amount: -500 },
        { journal_entry_id: entry2, amount: -300 },
      ],
    }
    matchMock.mockResolvedValueOnce({
      dry_run: false,
      considered: 1,
      applied: [
        { external_id: ROW, journal_entry_id: ENTRY, allocated_amount: -500 },
        { external_id: ROW, journal_entry_id: entry2, allocated_amount: -300 },
      ],
      skipped: [],
    })
    const res = await linksPOST(
      req(`${BASE}/bank:${cash}/links`, { method: 'POST', body: { pairs: [pair] } }),
      params({ accountKey: `bank:${cash}` }),
    )
    expect(res.status).toBe(200)
    expect(matchMock).toHaveBeenLastCalledWith(expect.anything(), COMPANY_ID, 'user-1', `bank:${cash}`, expect.objectContaining({ pairs: [pair] }), { dryRun: false })
    const body = (await res.json()) as { data: { applied: Array<{ allocated_amount?: number }> } }
    expect(body.data.applied.map((a) => a.allocated_amount)).toEqual([-500, -300])
  })

  describe('links without an outside row: verifikat settled against each other (crm#1074)', () => {
    const cash = '55555555-5555-4555-8555-555555555555'
    const entry2 = '44444444-4444-4444-8444-444444444444'
    const settlementId = '66666666-6666-4666-8666-666666666666'
    const settlement = {
      settlement_id: settlementId,
      account_number: '1930',
      entries: [
        { journal_entry_id: ENTRY, voucher_series: 'A', voucher_number: 12, entry_date: '2026-03-18', amount: -1250 },
        { journal_entry_id: entry2, voucher_series: 'A', voucher_number: 31, entry_date: '2026-04-21', amount: 1250 },
      ],
    }
    const post = (body: unknown, init: { accountKey?: string; dryRun?: boolean } = {}) => {
      const accountKey = init.accountKey ?? `bank:${cash}`
      return linksPOST(req(`${BASE}/${accountKey}/links`, { method: 'POST', body, dryRun: init.dryRun }), params({ accountKey }))
    }

    it('401 without a valid key, 403 without reconciliation:write', async () => {
      mockValidate.mockResolvedValue({ valid: false, error: 'invalid' })
      expect((await post({ pairs: [{ journal_entry_ids: [ENTRY, entry2] }] })).status).toBe(401)
      authOk(['reconciliation:read'])
      expect((await post({ pairs: [{ journal_entry_ids: [ENTRY, entry2] }] })).status).toBe(403)
      expect(matchMock).not.toHaveBeenCalled()
    })

    it('400 for one verifikat with no outside row', async () => {
      authOk(['reconciliation:write'])
      expect((await post({ pairs: [{ journal_entry_ids: [ENTRY] }] })).status).toBe(400)
      expect((await post({ pairs: [{ external_ids: [], journal_entry_ids: [ENTRY] }] })).status).toBe(400)
      expect(matchMock).not.toHaveBeenCalled()
    })

    it('404 for a malformed account key and for an account the company does not have', async () => {
      authOk(['reconciliation:write'])
      expect((await post({ pairs: [{ journal_entry_ids: [ENTRY, entry2] }] }, { accountKey: 'bank:nope' })).status).toBe(404)
      matchMock.mockResolvedValueOnce(null)
      expect((await post({ pairs: [{ journal_entry_ids: [ENTRY, entry2] }] })).status).toBe(404)
    })

    it('settles two verifikat, external_ids defaulting to empty, and previews the same pair on a dry run', async () => {
      authOk(['reconciliation:write'])
      matchMock.mockResolvedValueOnce({ dry_run: false, considered: 1, applied: [], settled: [settlement], skipped: [] })
      const res = await post({ pairs: [{ journal_entry_ids: [ENTRY, entry2] }] })
      expect(res.status).toBe(200)
      expect(matchMock).toHaveBeenLastCalledWith(
        expect.anything(),
        COMPANY_ID,
        'user-1',
        `bank:${cash}`,
        expect.objectContaining({ pairs: [{ external_ids: [], journal_entry_ids: [ENTRY, entry2] }] }),
        { dryRun: false },
      )
      const body = (await res.json()) as { data: { settled: unknown[]; applied: unknown[] } }
      expect(body.data.settled).toEqual([settlement])
      expect(body.data.applied).toEqual([])

      matchMock.mockResolvedValueOnce({
        dry_run: true,
        considered: 1,
        applied: [],
        settled: [{ ...settlement, settlement_id: null }],
        skipped: [],
      })
      const preview = await post({ pairs: [{ external_ids: [], journal_entry_ids: [ENTRY, entry2] }] }, { dryRun: true })
      expect(preview.status).toBe(200)
      expect(preview.headers.get('X-Dry-Run')).toBe('true')
      expect(matchMock).toHaveBeenLastCalledWith(expect.anything(), COMPANY_ID, 'user-1', `bank:${cash}`, expect.anything(), { dryRun: true })
    })

    it('DELETE with the settlement id undoes it, and 404s an account the company does not have', async () => {
      authOk(['reconciliation:write'])
      unmatchMock.mockResolvedValueOnce({
        external_id: settlementId,
        previous_journal_entry_id: null,
        settlement_id: settlementId,
        journal_entry_ids: [ENTRY, entry2],
      })
      const del = () =>
        linkDELETE(req(`${BASE}/bank:${cash}/links/${settlementId}`, { method: 'DELETE' }), params({ accountKey: `bank:${cash}`, linkId: settlementId }))
      const res = await del()
      expect(res.status).toBe(200)
      expect(unmatchMock).toHaveBeenLastCalledWith(expect.anything(), COMPANY_ID, 'user-1', `bank:${cash}`, settlementId)
      const body = (await res.json()) as { data: { settlement_id: string; journal_entry_ids: string[] } }
      expect(body.data).toMatchObject({ settlement_id: settlementId, journal_entry_ids: [ENTRY, entry2] })

      unmatchMock.mockResolvedValueOnce(null)
      expect((await del()).status).toBe(404)
    })
  })

  it('DELETE ?dry_run=true lists every row that goes with this one, and unlinks nothing', async () => {
    const bank = 'bank:44444444-4444-4444-8444-444444444444'
    const preview = async (together: string[]) => {
      unmatchedTogetherMock.mockResolvedValueOnce(together)
      const res = await linkDELETE(req(`${BASE}/${bank}/links/${ROW}?dry_run=true`, { method: 'DELETE' }), params({ accountKey: bank, linkId: ROW }))
      expect(res.status).toBe(200)
      return JSON.stringify(await res.json())
    }
    expect(await preview([ROW, ENTRY])).toContain(`"released_external_ids":["${ROW}","${ENTRY}"]`)
    expect(await preview([])).not.toContain('released_external_ids')
    expect(unmatchMock).not.toHaveBeenCalled()
  })

  it('DELETE link unmatches and 404s a non-uuid link id', async () => {
    authOk(['reconciliation:write'])
    const ok = await linkDELETE(req(`${BASE}/skattekonto/links/${ROW}`, { method: 'DELETE' }), params({ accountKey: 'skattekonto', linkId: ROW }))
    expect(ok.status).toBe(200)
    expect(unmatchMock).toHaveBeenCalledWith(expect.anything(), COMPANY_ID, 'user-1', 'skattekonto', ROW)
    const bad = await linkDELETE(req(`${BASE}/skattekonto/links/abc`, { method: 'DELETE' }), params({ accountKey: 'skattekonto', linkId: 'abc' }))
    expect(bad.status).toBe(404)
  })

  describe('refusals are typed 4xx, never 500 INTERNAL_ERROR (PH 194)', () => {
    const BANK = `bank:${CASH}`
    const del = () =>
      linkDELETE(req(`${BASE}/${BANK}/links/${ROW}`, { method: 'DELETE' }), params({ accountKey: BANK, linkId: ROW }))
    type ErrorBody = { error: { code: string; message: string; recovery_hint?: string; details?: { reason?: string } } }

    it('401 without a valid key, 403 without reconciliation:write', async () => {
      mockValidate.mockResolvedValue({ valid: false, error: 'invalid' })
      expect((await del()).status).toBe(401)
      authOk(['reconciliation:read'])
      expect((await del()).status).toBe(403)
      expect(unmatchMock).not.toHaveBeenCalled()
    })

    it('409 RECONCILIATION_UNLINK_IS_BOOKING for a bank row booked from itself, with the storno hint', async () => {
      authOk(['reconciliation:write'])
      const sv = 'Transaktionen är bokförd med verifikatet, inte bara kopplad till det, så kopplingen kan inte tas bort.'
      unmatchMock.mockRejectedValueOnce(new SkattekontoLinkError(sv, 'LINK_IS_BOOKING'))
      const res = await del()
      expect(res.status).toBe(409)
      const body = (await res.json()) as ErrorBody
      expect(body.error.code).toBe('RECONCILIATION_UNLINK_IS_BOOKING')
      expect(body.error.message).toBe(sv)
      expect(body.error.details?.reason).toBe('LINK_IS_BOOKING')
      expect(body.error.recovery_hint).toMatch(/storno/)
    })

    it('409 RECONCILIATION_NOT_LINKED for a row with no link, 404 NOT_FOUND for an unknown row', async () => {
      authOk(['reconciliation:write'])
      unmatchMock.mockRejectedValueOnce(new SkattekontoLinkError('Transaktionen är inte kopplad till något verifikat.', 'NOT_LINKED'))
      const notLinked = await del()
      expect(notLinked.status).toBe(409)
      expect(((await notLinked.json()) as ErrorBody).error.code).toBe('RECONCILIATION_NOT_LINKED')

      unmatchMock.mockRejectedValueOnce(new SkattekontoLinkError('Transaktionen hittades inte.', 'TRANSACTION_NOT_FOUND'))
      const missing = await del()
      expect(missing.status).toBe(404)
      expect(((await missing.json()) as ErrorBody).error).toMatchObject({ code: 'NOT_FOUND', message: 'Transaktionen hittades inte.' })
    })

    it('a failure that is no refusal stays a server error', async () => {
      authOk(['reconciliation:write'])
      unmatchMock.mockRejectedValueOnce(new Error('connection reset'))
      const res = await del()
      expect(res.status).toBe(500)
    })

    it('a write that timed out is TRANSIENT_ERROR, as a failed read is: the client may send it again', async () => {
      authOk(['reconciliation:write'])
      const actual = await vi.importActual<typeof import('@/lib/reconciliation/actions')>('@/lib/reconciliation/actions')
      unmatchMock.mockImplementationOnce(actual.unmatchLink)
      mockServiceClient.mockReturnValue(
        makeFlexibleSupabase({
          company_members: { data: { role: 'owner' } },
          idempotency_keys: { data: null },
          skattekonto_transactions: [
            { data: { id: ROW, journal_entry_id: ENTRY } },
            { data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } },
          ],
        }),
      )
      const res = await linkDELETE(
        req(`${BASE}/skattekonto/links/${ROW}`, { method: 'DELETE' }),
        params({ accountKey: 'skattekonto', linkId: ROW }),
      )
      expect(res.status).toBe(503)
      const body = (await res.json()) as ErrorBody
      expect(body.error.code).toBe('TRANSIENT_ERROR')
      expect(JSON.stringify(body)).not.toContain('statement timeout')
    })

    it('POST ignore answers a booked row 409 TX_IGNORE_ALREADY_BOOKED and a bad body 400', async () => {
      authOk(['reconciliation:write'])
      ignoreMock.mockRejectedValueOnce(new SkattekontoLinkError('En bokförd transaktion kan inte ignoreras.', 'ALREADY_BOOKED'))
      const booked = await ignorePOST(req(`${BASE}/${BANK}/items/${ROW}/ignore`, { method: 'POST' }), params({ accountKey: BANK, itemId: ROW }))
      expect(booked.status).toBe(409)
      expect(((await booked.json()) as ErrorBody).error).toMatchObject({
        code: 'TX_IGNORE_ALREADY_BOOKED',
        message: 'En bokförd transaktion kan inte ignoreras.',
      })
      const bad = await ignorePOST(
        req(`${BASE}/${BANK}/items/${ROW}/ignore`, { method: 'POST', body: { ignored: 'yes' } }),
        params({ accountKey: BANK, itemId: ROW }),
      )
      expect(bad.status).toBe(400)
    })
  })

  it('POST ignore defaults to ignored: true and accepts an explicit restore', async () => {
    authOk(['reconciliation:write'])
    const res = await ignorePOST(req(`${BASE}/skattekonto/items/${ROW}/ignore`, { method: 'POST' }), params({ accountKey: 'skattekonto', itemId: ROW }))
    expect(res.status).toBe(200)
    expect(ignoreMock).toHaveBeenCalledWith(expect.anything(), COMPANY_ID, 'skattekonto', ROW, true, 'user-1')
    await ignorePOST(req(`${BASE}/skattekonto/items/${ROW}/ignore`, { method: 'POST', body: { ignored: false } }), params({ accountKey: 'skattekonto', itemId: ROW }))
    expect(ignoreMock).toHaveBeenLastCalledWith(expect.anything(), COMPANY_ID, 'skattekonto', ROW, false, 'user-1')
  })
})
