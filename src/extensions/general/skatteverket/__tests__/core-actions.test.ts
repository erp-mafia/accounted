/**
 * The registry-resolved services behind the v1 AGI pre-validation and the
 * skattekonto sync (lib/core-actions.ts): the SKATTEVERKET_ENABLED and paid
 * capability gate a direct service call must apply itself, schema
 * re-validation before anything is sent, the SKV status mapping, that the
 * service writes no audit row of its own (the transport does, once per call),
 * and a sync preview that never reaches Skatteverket.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const hasCapabilityMock = vi.fn()
vi.mock('@/lib/entitlements/has-capability', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/entitlements/has-capability')>()
  return { ...actual, hasCapability: (...args: unknown[]) => hasCapabilityMock(...args) }
})
const huMock = vi.fn()
const iuMock = vi.fn()
vi.mock('../lib/agi-client', () => ({
  agiKontrolleraHU: (...args: unknown[]) => huMock(...args),
  agiKontrolleraIU: (...args: unknown[]) => iuMock(...args),
}))
const auditMock = vi.fn()
vi.mock('../lib/audit', () => ({ writeSkatteverketAudit: (...args: unknown[]) => auditMock(...args) }))
const resolveReadAuthMock = vi.fn()
vi.mock('../lib/resolve-auth', () => ({ resolveReadAuth: (...args: unknown[]) => resolveReadAuthMock(...args) }))
const syncMock = vi.fn()
vi.mock('../lib/skattekonto-sync', () => ({
  syncSkattekonto: (...args: unknown[]) => syncMock(...args),
  SKATTEKONTO_LAST_SYNCED_AT_KEY: 'skattekonto_last_synced_at',
}))
vi.mock('@/lib/extensions/context-factory', () => ({
  createExtensionContext: (supabase: unknown, userId: string, companyId: string) => ({
    supabase,
    userId,
    companyId,
    settings: { get: vi.fn().mockResolvedValue('2026-09-26T07:00:00.000Z'), set: vi.fn() },
  }),
}))

import { getErrorEntry } from '@/lib/errors/structured-errors'
import { SkatteverketAuthError } from '../lib/api-client'
import { SkatteverketSkattekontoError } from '../lib/skattekonto-client'
import { previewSkattekontoSync, syncSkattekontoNow, validateAgiUppgift } from '../lib/core-actions'
import { createTableMockSupabase } from '@/tests/helpers'

const db = createTableMockSupabase()
const supabase = db.supabase as never
const HU = { agRegistreradId: '165560000167', redovisningsPeriod: '202609', summaSkatteavdr: 8200 }

beforeEach(() => {
  vi.clearAllMocks()
  db.reset()
  process.env.SKATTEVERKET_ENABLED = 'true'
  hasCapabilityMock.mockResolvedValue(true)
  auditMock.mockResolvedValue(undefined)
})
afterEach(() => {
  delete process.env.SKATTEVERKET_ENABLED
})

describe('validateAgiUppgift', () => {
  it('answers EXTENSION_DISABLED when the integration is off, without calling SKV', async () => {
    delete process.env.SKATTEVERKET_ENABLED
    const result = await validateAgiUppgift(supabase, 'u', 'c', { uppgift: 'huvuduppgift', payload: HU })
    expect(result).toMatchObject({ ok: false, code: 'EXTENSION_DISABLED', http_status: 503 })
    expect(huMock).not.toHaveBeenCalled()
  })

  it('answers SKATTEVERKET_CAPABILITY_BLOCKED without the paid capability', async () => {
    hasCapabilityMock.mockResolvedValue(false)
    const result = await validateAgiUppgift(supabase, 'u', 'c', { uppgift: 'huvuduppgift', payload: HU })
    expect(result).toMatchObject({ ok: false, code: 'SKATTEVERKET_CAPABILITY_BLOCKED', http_status: 403 })
    expect(huMock).not.toHaveBeenCalled()
  })

  it('re-validates the payload against the v1.7 schema before sending', async () => {
    const result = await validateAgiUppgift(supabase, 'u', 'c', { uppgift: 'huvuduppgift', payload: { ...HU, extra: 1 } })
    expect(result).toMatchObject({ ok: false, code: 'VALIDATION_ERROR', http_status: 400 })
    expect(huMock).not.toHaveBeenCalled()
  })

  it('answers the kontrollsvar and leaves the audit row to the transport', async () => {
    huMock.mockResolvedValue({ ok: true, status: 200, data: { status: 'OK', fel: [] } })
    const result = await validateAgiUppgift(supabase, 'u', 'c', { uppgift: 'huvuduppgift', payload: HU })
    expect(result).toEqual({ ok: true, data: { status: 'OK', fel: [] } })
    expect(huMock).toHaveBeenCalledWith(supabase, 'u', 'c', HU)
    // agiKontrolleraHU's transport call writes the one row; a second one here
    // would double-count the call.
    expect(auditMock).not.toHaveBeenCalled()
  })

  it('maps an SKV 403 to SKATTEVERKET_ACCESS_DENIED with SKV\'s status and felkod', async () => {
    huMock.mockResolvedValue({ ok: false, status: 403, error: 'Behörighet saknas', body: { kod: 'E403' } })
    const result = await validateAgiUppgift(supabase, 'u', 'c', { uppgift: 'huvuduppgift', payload: HU })
    expect(result).toMatchObject({
      ok: false,
      code: 'SKATTEVERKET_ACCESS_DENIED',
      http_status: 403,
      details: { skv_status: 403, skv_kod: 'E403' },
    })
    expect(auditMock).not.toHaveBeenCalled()
  })

  it('maps a thrown auth error (no connection) to SKATTEVERKET_NOT_CONNECTED', async () => {
    huMock.mockRejectedValue(new SkatteverketAuthError('Inte ansluten', 'NOT_CONNECTED'))
    const result = await validateAgiUppgift(supabase, 'u', 'c', { uppgift: 'huvuduppgift', payload: HU })
    expect(result).toMatchObject({ ok: false, code: 'SKATTEVERKET_NOT_CONNECTED', details: { skv_code: 'NOT_CONNECTED' } })
  })
})

// The v1 API and the MCP tools come here, past the dashboard's own gate.
describe('a sandbox company speaks to no tax authority', () => {
  it('answers SANDBOX_BLOCKED without calling SKV', async () => {
    db.setTable('company_settings', { data: { is_sandbox: true } })
    huMock.mockResolvedValue({ ok: true, status: 200, data: { status: 'OK', fel: [] } })
    resolveReadAuthMock.mockResolvedValue({ ok: true, auth: { mode: 'system' }, source: 'system', tokenUserId: null })
    syncMock.mockResolvedValue({ booked: 0 })

    const refused = { ok: false, code: 'SANDBOX_BLOCKED', http_status: 403, error: getErrorEntry('SANDBOX_BLOCKED')!.message_sv }
    expect(await validateAgiUppgift(supabase, 'u', 'c', { uppgift: 'huvuduppgift', payload: HU })).toEqual(refused)
    expect(await previewSkattekontoSync(supabase, 'u', 'c')).toEqual(refused)
    expect(await syncSkattekontoNow(supabase, 'u', 'c')).toEqual(refused)
    expect(huMock).not.toHaveBeenCalled()
    expect(syncMock).not.toHaveBeenCalled()
  })

  it('calls nothing when the flag cannot be read', async () => {
    db.setTable('company_settings', { error: { message: 'connection lost' } })
    await expect(validateAgiUppgift(supabase, 'u', 'c', { uppgift: 'huvuduppgift', payload: HU })).rejects.toThrow('sandbox flag')
    await expect(syncSkattekontoNow(supabase, 'u', 'c')).rejects.toThrow('sandbox flag')
    expect(huMock).not.toHaveBeenCalled()
    expect(syncMock).not.toHaveBeenCalled()
  })
})

describe('skattekonto sync services', () => {
  it('the preview resolves the connection and never syncs', async () => {
    resolveReadAuthMock.mockResolvedValue({ ok: true, auth: { mode: 'system' }, source: 'system', tokenUserId: null })
    const result = await previewSkattekontoSync(supabase, 'u', 'c')
    expect(result).toEqual({ ok: true, data: { auth_source: 'system', last_synced_at: '2026-09-26T07:00:00.000Z' } })
    expect(syncMock).not.toHaveBeenCalled()
  })

  it('an expired connection answers SESSION_EXPIRED without a sync attempt', async () => {
    resolveReadAuthMock.mockResolvedValue({ ok: false, reason: 'needs_reconsent' })
    const result = await syncSkattekontoNow(supabase, 'u', 'c')
    expect(result).toMatchObject({ ok: false, code: 'SKATTEVERKET_NOT_CONNECTED', details: { skv_code: 'SESSION_EXPIRED' } })
    expect(syncMock).not.toHaveBeenCalled()
  })

  // B07: a company too new to have a skattekonto made "Synkronisera nu"
  // answer an unhandled 500 ("Skatteverket svarade med 404").
  it('no skattekonto at Skatteverket answers its own status and sentence, not a 500', async () => {
    resolveReadAuthMock.mockResolvedValue({ ok: true, auth: { mode: 'system' }, source: 'system', tokenUserId: null })
    syncMock.mockRejectedValue(
      new SkatteverketSkattekontoError('Inget skattekonto är registrerat hos Skatteverket.', null, 404),
    )
    const result = await syncSkattekontoNow(supabase, 'u', 'c')
    expect(result).toEqual({
      ok: false,
      code: 'SKATTEVERKET_API_ERROR',
      http_status: 502,
      error: 'Inget skattekonto är registrerat hos Skatteverket.',
      details: { skv_status: 404 },
    })
  })

  it('any other skattekonto failure still throws', async () => {
    resolveReadAuthMock.mockResolvedValue({ ok: true, auth: { mode: 'system' }, source: 'system', tokenUserId: null })
    const internal = new SkatteverketSkattekontoError('Internt fel hos Skatteverket.', 4, 500)
    syncMock.mockRejectedValue(internal)
    await expect(syncSkattekontoNow(supabase, 'u', 'c')).rejects.toBe(internal)
  })

  it('syncs on the resolved company auth', async () => {
    const auth = { mode: 'user', userId: 'owner' }
    resolveReadAuthMock.mockResolvedValue({ ok: true, auth, source: 'user', tokenUserId: 'owner' })
    syncMock.mockResolvedValue({ booked: 1, upcoming: 0, skipped: 0, saldoSkatteverket: 0, saldoKronofogden: 0, syncedAt: 'now' })
    const result = await syncSkattekontoNow(supabase, 'u', 'c')
    expect(result).toMatchObject({ ok: true, data: { booked: 1 } })
    // The audit rows name the member who asked, not the token owner.
    expect(syncMock).toHaveBeenCalledWith(expect.objectContaining({ companyId: 'c' }), auth, 'u')
  })
})
