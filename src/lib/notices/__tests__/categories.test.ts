import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createQueuedMockSupabase } from '@/tests/helpers'

const otherAccountHintMock = vi.hoisted(() => vi.fn())
const ombudReadAccessMock = vi.hoisted(() => vi.fn(async () => false))

vi.mock('@/lib/extensions/_generated/enabled-extensions', () => ({
  ENABLED_EXTENSION_IDS: new Set(['cloud-backup', 'skatteverket', 'arcim-migration', 'mail']),
}))
vi.mock('@/lib/notices/other-account-hint', () => ({
  shouldShowOtherAccountHint: otherAccountHintMock,
}))
vi.mock('@/lib/skatteverket/ombud-access', () => ({
  hasSkatteverketOmbudReadAccess: ombudReadAccessMock,
  // What the connection state asks: the same answer, or the failure itself.
  skatteverketOmbudReadAccessOrThrow: ombudReadAccessMock,
}))
const switchStateMock = vi.hoisted(() => vi.fn())
vi.mock('@/lib/bank-feed/switch-campaign', () => ({
  switchStateFor: (...args: unknown[]) => switchStateMock(...args),
}))

import {
  bankSwitchNeededNotice,
  bankSwitchUncoveredNotice,
  detectBackupFailing,
  detectBankSwitchNeeded,
  detectBankSwitchNotices,
  detectBankSwitchUncovered,
  detectBrokenBankConnections,
  detectExpiringBankConnections,
  detectFortnoxTopupStopped,
  detectKivraActivationWaiting,
  detectMailConnectionBroken,
  detectNoFiscalYear,
  detectOtherAccountHint,
  detectPosConnectionAction,
  detectSkvDisconnected,
  detectSkvUnexplained,
  detectVoucherFilesMissing,
  expiringBankConnectionsFrom,
  skvAuthErrorNeedsReconnect,
  skvStatusNeedsReconnect,
} from '../categories'
import { skvConnectionState } from '../predicates'

const { supabase: mockSupabase, enqueue, reset, findCall, findCalls } = createQueuedMockSupabase()
const supabase = mockSupabase as unknown as SupabaseClient
const COMPANY = 'company-1'
const USER = 'user-1'
const NOW = new Date('2026-08-19T12:00:00Z')

beforeEach(() => {
  vi.clearAllMocks()
  reset()
})

describe('expiringBankConnectionsFrom (pure day-math)', () => {
  const conn = (days: number | null) => ({
    id: 'c1',
    bank_name: 'SEB',
    consent_expires:
      days === null ? null : new Date(NOW.getTime() + days * 24 * 60 * 60 * 1000).toISOString(),
  })

  it('includes a consent expiring in exactly 14 days', () => {
    expect(expiringBankConnectionsFrom([conn(14)], NOW)).toEqual([
      { id: 'c1', bank_name: 'SEB', days_left: 14 },
    ])
  })

  it('excludes a consent expiring in 15 days', () => {
    expect(expiringBankConnectionsFrom([conn(15)], NOW)).toEqual([])
  })

  it('excludes an already-expired consent (days_left <= 0): that is broken, not expiring', () => {
    expect(expiringBankConnectionsFrom([conn(-1)], NOW)).toEqual([])
  })

  it('excludes rows without a consent date', () => {
    expect(expiringBankConnectionsFrom([conn(null)], NOW)).toEqual([])
  })

  it('rounds partial days up (1 hour left = 1 day)', () => {
    const row = {
      id: 'c1',
      bank_name: 'SEB',
      consent_expires: new Date(NOW.getTime() + 60 * 60 * 1000).toISOString(),
    }
    expect(expiringBankConnectionsFrom([row], NOW)).toEqual([
      { id: 'c1', bank_name: 'SEB', days_left: 1 },
    ])
  })
})

describe('skvStatusNeedsReconnect (pure)', () => {
  it('fires on needsReconsent', () => {
    expect(skvStatusNeedsReconnect({ connected: true, needsReconsent: true })).toBe(true)
  })
  it('fires on expired without refresh capability', () => {
    expect(skvStatusNeedsReconnect({ connected: true, expired: true, canRefresh: false })).toBe(true)
  })
  it('stays quiet when expired but refreshable', () => {
    expect(skvStatusNeedsReconnect({ connected: true, expired: true, canRefresh: true })).toBe(false)
  })
  it('stays quiet when not connected', () => {
    expect(skvStatusNeedsReconnect({ connected: false, needsReconsent: true })).toBe(false)
  })
  it('stays quiet when env-disabled', () => {
    expect(
      skvStatusNeedsReconnect({ connected: true, disabled: true, needsReconsent: true }),
    ).toBe(false)
  })
  it('stays quiet while reads run on the ombud grant, whatever the session says', () => {
    expect(skvStatusNeedsReconnect({ connected: true, ombud: true, needsReconsent: true })).toBe(false)
    expect(skvStatusNeedsReconnect({ connected: true, ombud: true, expired: true, canRefresh: false })).toBe(false)
  })
})

// The Kopplingar overview row (crm#1622): a stored session is not a working
// one. The row used to count token rows and showed Ansluten for a session
// that had expired a week earlier.
describe('skvConnectionState (pure)', () => {
  it('a dead stored session is reconnect, never connected', () => {
    expect(skvConnectionState({ connected: true, needsReconsent: true, expired: true, canRefresh: false })).toBe('reconnect')
    expect(skvConnectionState({ connected: true, expired: true, canRefresh: false })).toBe('reconnect')
  })
  it('a live or still refreshable session is connected', () => {
    expect(skvConnectionState({ connected: true, expired: false, canRefresh: true })).toBe('connected')
    expect(skvConnectionState({ connected: true, expired: true, canRefresh: true })).toBe('connected')
  })
  it('no session is off, unless the company reads on the ombud grant', () => {
    expect(skvConnectionState({ connected: false })).toBe('off')
    expect(skvConnectionState({ connected: false, ombud: true })).toBe('connected')
    expect(skvConnectionState({ connected: true, ombud: true, needsReconsent: true })).toBe('connected')
  })
})

describe('skvAuthErrorNeedsReconnect (pure)', () => {
  it('treats 401 with a non-NOT_CONNECTED code as reconnect', () => {
    expect(skvAuthErrorNeedsReconnect(401, 'SESSION_EXPIRED')).toBe(true)
    expect(skvAuthErrorNeedsReconnect(401, undefined)).toBe(true)
  })
  it('treats 401 NOT_CONNECTED as not-connected, not reconnect', () => {
    expect(skvAuthErrorNeedsReconnect(401, 'NOT_CONNECTED')).toBe(false)
  })
  it('never fires on non-401 statuses', () => {
    expect(skvAuthErrorNeedsReconnect(500, 'SESSION_EXPIRED')).toBe(false)
  })
})

describe('bank switch notices', () => {
  const DEADLINE_PARAM = Date.parse('2026-11-09T12:00:00Z')
  const state = (overrides: Record<string, unknown> = {}) => ({
    state: 'pending',
    pending: [{ connection_id: 'c1', bank_name: 'Swedbank' }],
    uncovered: [],
    open_payments: 0,
    deadline: '2026-11-09',
    days_left: 20,
    passed: false,
    urgent: false,
    ...overrides,
  })

  it('stays quiet while the campaign is off or does not apply (switchStateFor answers null)', async () => {
    switchStateMock.mockResolvedValue(null)
    await expect(detectBankSwitchNeeded(supabase, COMPANY, NOW)).resolves.toBeNull()
    await expect(detectBankSwitchUncovered(supabase, COMPANY, NOW)).resolves.toBeNull()
    await expect(detectBankSwitchNotices(supabase, COMPANY, NOW)).resolves.toEqual([])
    expect(switchStateMock).toHaveBeenCalledWith({ supabase, companyId: COMPANY }, { now: NOW })
  })

  it('asks to update the one connection, its "här" linking straight into the switch', async () => {
    switchStateMock.mockResolvedValue(state())
    const notice = await detectBankSwitchNeeded(supabase, COMPANY, NOW)
    expect(notice).toEqual({
      id: 'bank_switch_needed:c1=2026-11-09',
      category: 'bank_switch_needed',
      severity: 'warning',
      messageKey: 'bank_switch_update_one',
      messageParams: { bank: 'Swedbank', deadline: DEADLINE_PARAM },
      actionKey: 'bank_switch_here',
      actionHref: '/settings/connections?bank_connect_switch=c1',
    })
    // An unnamed connection gets the same plain line.
    expect(bankSwitchNeededNotice(state({ pending: [{ connection_id: 'c1', bank_name: '' }] }) as never)?.messageKey).toBe('bank_switch_update_one')
  })

  it('folds several connections into one counted notice linking to Kopplingar, with a bounded id', async () => {
    const digest = createHash('sha256').update('c1=2026-11-09,c2=2026-11-09').digest('hex').slice(0, 8)
    const notice = bankSwitchNeededNotice(state({ pending: [{ connection_id: 'c2', bank_name: 'SEB' }, { connection_id: 'c1', bank_name: 'Swedbank' }] }) as never)
    expect(notice).toMatchObject({
      id: `bank_switch_needed:2@${digest}`,
      messageKey: 'bank_switch_update_many',
      messageParams: { count: 2, deadline: DEADLINE_PARAM },
      actionKey: 'bank_switch_here',
      actionHref: '/settings/connections?bank_connect_switch=all',
    })
  })

  it('becomes the broken-connection wording past the deadline, under a new id so a dismissal resurfaces', () => {
    const notice = bankSwitchNeededNotice(state({ passed: true, days_left: -1, urgent: true }) as never)
    expect(notice).toMatchObject({
      id: 'bank_switch_needed:c1=2026-11-09:stopped',
      severity: 'error',
      messageKey: 'bank_switch_stopped_one',
      messageParams: { bank: 'Swedbank', deadline: DEADLINE_PARAM },
      actionKey: 'bank_switch_action',
      actionHref: '/settings/connections?bank_connect_switch=c1',
    })
    expect(bankSwitchNeededNotice(state({ pending: [] }) as never)).toBeNull()
  })

  it('sends banks the new provider does not reach to the file import', async () => {
    switchStateMock.mockResolvedValue(state({ state: 'uncovered', pending: [], uncovered: [{ connection_id: 'c9', bank_name: 'Wise' }] }))
    const notice = await detectBankSwitchUncovered(supabase, COMPANY, NOW)
    expect(notice).toEqual({
      id: 'bank_switch_uncovered:c9',
      category: 'bank_switch_uncovered',
      severity: 'warning',
      messageKey: 'bank_uncovered_one',
      // Before the deadline the line names the day the feed ends.
      messageParams: { bank: 'Wise', deadline: DEADLINE_PARAM },
      actionKey: 'bank_uncovered_action',
      actionHref: '/import',
    })
    expect(bankSwitchUncoveredNotice(state({ uncovered: [{ connection_id: 'a', bank_name: 'Wise' }, { connection_id: 'b', bank_name: 'PayPal' }] }) as never)).toMatchObject({
      messageKey: 'bank_uncovered_many',
      messageParams: { count: 2, deadline: DEADLINE_PARAM },
    })
  })

  it('says past the deadline that the old connection to an unreachable bank has ended, under a new id', () => {
    const notice = bankSwitchUncoveredNotice(state({ state: 'uncovered', pending: [], uncovered: [{ connection_id: 'c9', bank_name: 'Wise' }], passed: true, days_left: -1 }) as never)
    expect(notice).toEqual({
      id: 'bank_switch_uncovered:c9:stopped',
      category: 'bank_switch_uncovered',
      severity: 'warning',
      messageKey: 'bank_uncovered_stopped_one',
      messageParams: { bank: 'Wise' },
      actionKey: 'bank_uncovered_action',
      actionHref: '/import',
    })
    expect(bankSwitchUncoveredNotice(state({ passed: true, uncovered: [{ connection_id: 'a', bank_name: '' }] }) as never)?.messageKey).toBe('bank_uncovered_stopped_one_unnamed')
    expect(bankSwitchUncoveredNotice(state({ passed: true, uncovered: [{ connection_id: 'a', bank_name: 'Wise' }, { connection_id: 'b', bank_name: 'PayPal' }] }) as never)?.messageKey).toBe('bank_uncovered_stopped_many')
  })

  it('has every past-deadline wording in both locales, saying the connection has ended', async () => {
    const sv = (await import('@/messages/sv.json')).default as { notices: Record<string, string>; dashboard: Record<string, string> }
    const en = (await import('@/messages/en.json')).default as { notices: Record<string, string>; dashboard: Record<string, string> }
    for (const key of ['bank_switch_stopped_one', 'bank_switch_stopped_one_unnamed', 'bank_switch_stopped_many', 'bank_uncovered_stopped_one', 'bank_uncovered_stopped_one_unnamed', 'bank_uncovered_stopped_many']) {
      expect(sv.notices[key]).toContain('upphört')
      expect(en.notices[key]).toContain('ended')
    }
    expect(sv.dashboard.row_bank_switch_stopped).toContain('har upphört')
    expect(en.dashboard.row_bank_switch_stopped).toContain('has ended')
  })

  it('derives both notices from one read of the state', async () => {
    switchStateMock.mockResolvedValue(state({ uncovered: [{ connection_id: 'c9', bank_name: 'Wise' }] }))
    const notices = await detectBankSwitchNotices(supabase, COMPANY, NOW)
    expect(notices.map((n) => n.category)).toEqual(['bank_switch_needed', 'bank_switch_uncovered'])
    expect(switchStateMock).toHaveBeenCalledTimes(1)
  })

  it('soft-fails to nothing when the state cannot be read', async () => {
    switchStateMock.mockRejectedValue(new Error('boom'))
    await expect(detectBankSwitchNeeded(supabase, COMPANY, NOW)).resolves.toBeNull()
    await expect(detectBankSwitchNotices(supabase, COMPANY, NOW)).resolves.toEqual([])
  })
})

describe('detectBrokenBankConnections', () => {
  it('returns null when no connection is broken', async () => {
    enqueue({ data: [] })
    await expect(detectBrokenBankConnections(supabase, COMPANY)).resolves.toBeNull()
    expect(findCall('bank_connections', 'in')).toEqual(['status', ['expired', 'error']])
  })

  it('treats an Open Payments connection exactly like an Enable Banking one: no aggregator or provider filter', async () => {
    enqueue({ data: [{ id: 'c1', status: 'expired', bank_name: 'Swedbank' }] })
    const notice = await detectBrokenBankConnections(supabase, COMPANY)
    expect(notice).toMatchObject({ messageKey: 'bank_broken_one', messageParams: { bank: 'Swedbank' }, actionHref: '/settings/banking' })
    expect(findCalls('bank_connections', 'eq')).toEqual([['company_id', COMPANY]])
    enqueue({ data: [{ id: 'c2', bank_name: 'Swedbank', consent_expires: new Date(NOW.getTime() + 3 * 24 * 60 * 60 * 1000).toISOString() }] })
    const expiring = await detectExpiringBankConnections(supabase, COMPANY, NOW)
    expect(expiring).toMatchObject({ messageKey: 'bank_expiring_one', messageParams: { bank: 'Swedbank', days: 3 }, actionHref: '/settings/banking' })
    expect(findCalls('bank_connections', 'eq')).toEqual([['company_id', COMPANY], ['company_id', COMPANY], ['status', 'active']])
  })

  it('shapes a single broken connection with its bank name', async () => {
    enqueue({ data: [{ id: 'c1', status: 'expired', bank_name: 'SEB' }] })
    const notice = await detectBrokenBankConnections(supabase, COMPANY)
    expect(notice).toMatchObject({
      id: 'bank_connection_broken:c1=expired',
      category: 'bank_connection_broken',
      severity: 'error',
      messageKey: 'bank_broken_one',
      messageParams: { bank: 'SEB' },
      actionHref: '/settings/banking',
    })
  })

  it('uses the unnamed message variant when the single broken connection has no bank name', async () => {
    enqueue({ data: [{ id: 'c1', status: 'expired', bank_name: null }] })
    const notice = await detectBrokenBankConnections(supabase, COMPANY)
    expect(notice).toMatchObject({
      id: 'bank_connection_broken:c1=expired',
      messageKey: 'bank_broken_one_unnamed',
    })
    expect(notice?.messageParams).toBeUndefined()
  })

  it('folds several broken connections into one counted notice with a bounded, stable id', async () => {
    const digest = createHash('sha256').update('c1=expired,c2=error').digest('hex').slice(0, 8)
    enqueue({
      data: [
        { id: 'c2', status: 'error', bank_name: 'Nordea' },
        { id: 'c1', status: 'expired', bank_name: 'SEB' },
      ],
    })
    const notice = await detectBrokenBankConnections(supabase, COMPANY)
    expect(notice).toMatchObject({
      id: `bank_connection_broken:2@${digest}`,
      messageKey: 'bank_broken_many',
      messageParams: { count: 2 },
    })
  })

  it('keeps the id under 200 chars for 30 broken connections, stable across orderings', async () => {
    const rows = Array.from({ length: 30 }, (_, i) => ({
      id: `3f8b2c1a-0000-4000-8000-${String(i).padStart(12, '0')}`,
      status: i % 2 === 0 ? 'expired' : 'error',
      bank_name: null,
    }))
    enqueue({ data: rows })
    enqueue({ data: [...rows].reverse() })
    const first = await detectBrokenBankConnections(supabase, COMPANY)
    const second = await detectBrokenBankConnections(supabase, COMPANY)
    expect(first?.id).toBeDefined()
    expect(first?.id.length).toBeLessThan(200)
    expect(first?.id).toMatch(/^bank_connection_broken:30@[0-9a-f]{8}$/)
    expect(second?.id).toBe(first?.id)
  })

  it('soft-fails to null on query error', async () => {
    enqueue({ error: { message: 'boom' } })
    await expect(detectBrokenBankConnections(supabase, COMPANY)).resolves.toBeNull()
  })
})

describe('detectExpiringBankConnections', () => {
  const expires = new Date(NOW.getTime() + 10 * 24 * 60 * 60 * 1000).toISOString()

  it('only considers active connections (broken supersedes expiring)', async () => {
    enqueue({ data: [] })
    await detectExpiringBankConnections(supabase, COMPANY, NOW)
    expect(findCalls('bank_connections', 'eq')).toEqual([
      ['company_id', COMPANY],
      ['status', 'active'],
    ])
  })

  it('discriminates the id on the consent date, not the ticking countdown', async () => {
    enqueue({ data: [{ id: 'c1', bank_name: 'SEB', consent_expires: expires }] })
    const notice = await detectExpiringBankConnections(supabase, COMPANY, NOW)
    expect(notice).toMatchObject({
      id: `bank_connection_expiring:c1=${expires}`,
      category: 'bank_connection_expiring',
      severity: 'warning',
      messageKey: 'bank_expiring_one',
      messageParams: { bank: 'SEB', days: 10 },
    })
  })

  it('collapses several expiring consents into a bounded digest id', async () => {
    enqueue({
      data: [
        { id: 'c1', bank_name: 'SEB', consent_expires: expires },
        { id: 'c2', bank_name: 'Nordea', consent_expires: expires },
      ],
    })
    const notice = await detectExpiringBankConnections(supabase, COMPANY, NOW)
    expect(notice?.id).toMatch(/^bank_connection_expiring:2@[0-9a-f]{8}$/)
    expect(notice).toMatchObject({ messageKey: 'bank_expiring_many', messageParams: { count: 2 } })
  })

  it('returns null when every consent is further out than 14 days', async () => {
    const far = new Date(NOW.getTime() + 30 * 24 * 60 * 60 * 1000).toISOString()
    enqueue({ data: [{ id: 'c1', bank_name: 'SEB', consent_expires: far }] })
    await expect(detectExpiringBankConnections(supabase, COMPANY, NOW)).resolves.toBeNull()
  })

  it('soft-fails to null on query error', async () => {
    enqueue({ error: { message: 'boom' } })
    await expect(detectExpiringBankConnections(supabase, COMPANY, NOW)).resolves.toBeNull()
  })
})

describe('detectSkvDisconnected', () => {
  it('stays silent on a dead session when the company reads through Accounted as ombud', async () => {
    enqueue({
      data: {
        status: 'needs_reconsent',
        expires_at: '2026-08-19T10:00:00Z',
        refresh_token: 'ciphertext',
        refresh_count: 1,
        last_error_at: '2026-08-18T03:00:00Z',
      },
    })
    ombudReadAccessMock.mockResolvedValueOnce(true)
    await expect(detectSkvDisconnected(supabase, USER, COMPANY, NOW)).resolves.toBeNull()
    expect(ombudReadAccessMock).toHaveBeenCalledWith(COMPANY)
  })

  it('never asks about the ombud for a healthy session', async () => {
    enqueue({ data: null })
    await detectSkvDisconnected(supabase, USER, COMPANY, NOW)
    expect(ombudReadAccessMock).not.toHaveBeenCalled()
  })

  it('returns null when no token row exists (not connected)', async () => {
    enqueue({ data: null })
    await expect(detectSkvDisconnected(supabase, USER, COMPANY, NOW)).resolves.toBeNull()
  })

  it('fires on a needs_reconsent row, discriminated by the error timestamp', async () => {
    enqueue({
      data: {
        status: 'needs_reconsent',
        expires_at: '2026-08-19T10:00:00Z',
        refresh_token: 'ciphertext',
        refresh_count: 1,
        last_error_at: '2026-08-18T03:00:00Z',
      },
    })
    const notice = await detectSkvDisconnected(supabase, USER, COMPANY, NOW)
    expect(notice).toMatchObject({
      id: 'skv_disconnected:needs_reconsent@2026-08-18T03:00:00Z',
      category: 'skv_disconnected',
      severity: 'error',
      actionHref: '/settings/skatteverket',
    })
    expect(findCall('skatteverket_tokens', 'eq')).toEqual(['user_id', USER])
  })

  it('fires on an expired token with no refresh token left', async () => {
    enqueue({
      data: {
        status: 'active',
        expires_at: '2026-08-19T10:00:00Z',
        refresh_token: null,
        refresh_count: 0,
        last_error_at: null,
      },
    })
    const notice = await detectSkvDisconnected(supabase, USER, COMPANY, NOW)
    expect(notice).toMatchObject({ id: 'skv_disconnected:expired@2026-08-19T10:00:00Z' })
  })

  it('fires on an expired token whose refresh budget is exhausted', async () => {
    enqueue({
      data: {
        status: 'active',
        expires_at: '2026-08-19T10:00:00Z',
        refresh_token: 'ciphertext',
        refresh_count: 10,
        last_error_at: null,
      },
    })
    await expect(detectSkvDisconnected(supabase, USER, COMPANY, NOW)).resolves.toMatchObject({
      category: 'skv_disconnected',
    })
  })

  it('fires on a token expired hours ago even though a refresh token is still stored (dead 65-minute session)', async () => {
    enqueue({
      data: {
        status: 'active',
        expires_at: '2026-08-19T10:00:00Z',
        refresh_token: 'ciphertext',
        refresh_count: 3,
        last_error_at: null,
      },
    })
    await expect(detectSkvDisconnected(supabase, USER, COMPANY, NOW)).resolves.toMatchObject({
      id: 'skv_disconnected:expired@2026-08-19T10:00:00Z',
    })
  })

  it('stays quiet while the token is expired but inside the refresh window', async () => {
    enqueue({
      data: {
        status: 'active',
        // Three minutes past access-token expiry: the 65-minute refresh token still works.
        expires_at: '2026-08-19T11:57:00Z',
        refresh_token: 'ciphertext',
        refresh_count: 3,
        last_error_at: null,
      },
    })
    await expect(detectSkvDisconnected(supabase, USER, COMPANY, NOW)).resolves.toBeNull()
  })

  it('stays quiet on a healthy, unexpired token', async () => {
    enqueue({
      data: {
        status: 'active',
        expires_at: '2026-08-19T14:00:00Z',
        refresh_token: 'ciphertext',
        refresh_count: 0,
        last_error_at: null,
      },
    })
    await expect(detectSkvDisconnected(supabase, USER, COMPANY, NOW)).resolves.toBeNull()
  })

  it('soft-fails to null on query error', async () => {
    enqueue({ error: { message: 'boom' } })
    await expect(detectSkvDisconnected(supabase, USER, COMPANY, NOW)).resolves.toBeNull()
  })
})

describe('detectBackupFailing', () => {
  it('returns null when nothing is connected', async () => {
    enqueue({ data: [] })
    await expect(detectBackupFailing(supabase, COMPANY)).resolves.toBeNull()
  })

  it('returns null when connected backups are healthy', async () => {
    enqueue({
      data: [
        { key: 'google_drive_connection', value: { status: 'active' } },
        { key: 'google_drive_schedule', value: { last_auto_sync_status: 'success' } },
      ],
    })
    await expect(detectBackupFailing(supabase, COMPANY)).resolves.toBeNull()
  })

  it('fires the reauth message when every failing provider needs reauth', async () => {
    enqueue({
      data: [
        {
          key: 'google_drive_connection',
          value: { status: 'needs_reauth', needs_reauth_at: '2026-08-17T00:00:00Z' },
        },
      ],
    })
    const notice = await detectBackupFailing(supabase, COMPANY)
    expect(notice).toMatchObject({
      id: 'backup_failing:google_drive=reauth',
      category: 'backup_failing',
      severity: 'error',
      messageKey: 'backup_reauth',
      messageParams: { provider: 'Google Drive' },
      actionHref: '/export#cloud-backup',
    })
  })

  it('keeps the id stable while the cron re-stamps last_auto_sync_at on the SAME incident', async () => {
    const failingRun = (stampedAt: string) => [
      { key: 'google_drive_connection', value: { status: 'active' } },
      {
        key: 'google_drive_schedule',
        value: { last_auto_sync_status: 'error', last_auto_sync_at: stampedAt },
      },
    ]
    enqueue({ data: failingRun('2026-08-18T02:00:00Z') })
    enqueue({ data: failingRun('2026-08-19T02:00:00Z') })
    const first = await detectBackupFailing(supabase, COMPANY)
    const second = await detectBackupFailing(supabase, COMPANY)
    expect(first?.id).toBe('backup_failing:google_drive=sync_error')
    expect(second?.id).toBe(first?.id)
  })

  it('folds two failing providers into ONE notice with both names and a sorted id', async () => {
    enqueue({
      data: [
        { key: 'google_drive_connection', value: { status: 'needs_reauth' } },
        { key: 'dropbox_connection', value: { status: 'active' } },
        {
          key: 'dropbox_schedule',
          value: { last_auto_sync_status: 'error', last_auto_sync_at: '2026-08-18T02:00:00Z' },
        },
      ],
    })
    const notice = await detectBackupFailing(supabase, COMPANY)
    expect(notice).toMatchObject({
      id: 'backup_failing:dropbox=sync_error,google_drive=reauth',
      messageKey: 'backup_failing',
      messageParams: { provider: 'Google Drive + Dropbox' },
    })
  })

  it('ignores an errored schedule for a provider without a connection', async () => {
    enqueue({
      data: [{ key: 'dropbox_schedule', value: { last_auto_sync_status: 'error' } }],
    })
    await expect(detectBackupFailing(supabase, COMPANY)).resolves.toBeNull()
  })

  it('soft-fails to null on query error', async () => {
    enqueue({ error: { message: 'boom' } })
    await expect(detectBackupFailing(supabase, COMPANY)).resolves.toBeNull()
  })
})

describe('detectOtherAccountHint', () => {
  it('shapes the hint as the lowest-priority notice when the detector fires', async () => {
    otherAccountHintMock.mockResolvedValue(true)
    await expect(detectOtherAccountHint(supabase, COMPANY, USER)).resolves.toMatchObject({
      id: 'other_account_hint',
      category: 'other_account_hint',
      severity: 'warning',
    })
  })

  it('returns null when the detector stays quiet', async () => {
    otherAccountHintMock.mockResolvedValue(false)
    await expect(detectOtherAccountHint(supabase, COMPANY, USER)).resolves.toBeNull()
  })

  it('soft-fails to null when the detector throws', async () => {
    otherAccountHintMock.mockRejectedValue(new Error('boom'))
    await expect(detectOtherAccountHint(supabase, COMPANY, USER)).resolves.toBeNull()
  })
})

describe('never-throws contract', () => {
  it('every predicate resolves null when the client itself throws', async () => {
    const throwing = {
      from: () => {
        throw new Error('client exploded')
      },
    } as unknown as SupabaseClient
    otherAccountHintMock.mockRejectedValue(new Error('client exploded'))
    await expect(detectBrokenBankConnections(throwing, COMPANY)).resolves.toBeNull()
    await expect(detectExpiringBankConnections(throwing, COMPANY, NOW)).resolves.toBeNull()
    await expect(detectSkvDisconnected(throwing, USER, COMPANY, NOW)).resolves.toBeNull()
    await expect(detectBackupFailing(throwing, COMPANY)).resolves.toBeNull()
    await expect(detectOtherAccountHint(throwing, COMPANY, USER)).resolves.toBeNull()
    await expect(detectNoFiscalYear(throwing, COMPANY)).resolves.toBeNull()
    await expect(detectPosConnectionAction(throwing, COMPANY)).resolves.toBeNull()
    await expect(detectKivraActivationWaiting(throwing, COMPANY, NOW)).resolves.toBeNull()
    await expect(detectMailConnectionBroken(throwing, USER, COMPANY)).resolves.toBeNull()
  })
})

describe('detectVoucherFilesMissing', () => {
  const run = (overrides: Record<string, unknown> = {}) => ({
    data: {
      value: {
        provider: 'fortnox', startedAt: '2026-08-18T12:00:00Z', complete: true, vouchersWithoutFiles: 1240,
        unreachableSources: [{ source: 'voucher_files', scope: 'connectfile', reason: 'permission', providerMessage: null }],
        ...overrides,
      },
    },
  })
  const detect = () => detectVoucherFilesMissing(supabase, COMPANY, USER)

  it('says for how many verifikat the files can be fetched and leads to the connection', async () => {
    enqueue(run())
    enqueue({ data: { id: 'consent-1' } })
    enqueue({ data: { role: 'member' } })
    await expect(detect()).resolves.toEqual({
      id: 'voucher_files_missing:consent-1',
      category: 'voucher_files_missing',
      severity: 'info',
      messageKey: 'voucher_files_missing',
      messageParams: { count: 1240, provider: 'Fortnox' },
      actionKey: 'voucher_files_missing_action',
      actionHref: '/import?mode=migration',
    })
    expect(findCalls('provider_consents', 'eq')).toEqual([['company_id', COMPANY], ['provider', 'fortnox'], ['status', 1]])
  })

  it.each([
    ['no run was kept', { data: null }],
    ['a later run got through', run({ unreachableSources: [] })],
    ['every imported verifikat has its file', run({ vouchersWithoutFiles: 0 })],
  ])('stays quiet when %s, and asks nothing more', async (_label, kept) => {
    enqueue(kept)
    await expect(detect()).resolves.toBeNull()
    expect(findCalls('provider_consents', 'select')).toEqual([])
  })

  /** An unfinished run, and the rows that say whether anybody carries it on (readUnderlagFetch). */
  const unfinished = (overrides: Record<string, unknown> = {}, silentHours = 0) => {
    const kept = run({
      complete: false, scanned: 40, total: 100, nextCursor: 'file-40', unreachableSources: [], vouchersWithoutFiles: undefined,
      ...overrides,
    })
    enqueue(kept)
    enqueue({ data: { ...kept.data, updated_at: new Date(Date.now() - silentHours * 60 * 60_000).toISOString() } })
    enqueue({ data: null })
    enqueue({ data: [] })
    enqueue({ data: [{ id: 'consent-1' }] })
  }

  it('cannot tell while a new run is going: nothing to show, and a dismissal is kept', async () => {
    unfinished()
    await expect(detect()).resolves.toEqual({ unsettled: 'voucher_files_missing' })
    expect(findCalls('company_members', 'select')).toEqual([])
  })

  // The migration page was the only place that said such a run had stopped.
  it.each([
    ['the server gave up, before the first file', { scanned: 0, total: 0, nextCursor: null, driver: 'server', serverFailures: 5 }, 0],
    ['the server gave up midway', { serverFailures: 5 }, 0],
    ['has gone silent', {}, 3],
  ])('says there is more to fetch when a run nobody carries on %s', async (_label, overrides, silentHours) => {
    unfinished(overrides, silentHours)
    enqueue({ data: { id: 'consent-1' } })
    enqueue({ data: { role: 'owner' } })
    await expect(detect()).resolves.toEqual({
      id: 'voucher_files_missing:consent-1',
      category: 'voucher_files_missing',
      severity: 'info',
      messageKey: 'voucher_files_unfinished',
      messageParams: { provider: 'Fortnox' },
      actionKey: 'voucher_files_missing_action',
      actionHref: '/import?mode=migration',
    })
  })

  it.each([
    ['the number is not counted yet', run({ vouchersWithoutFiles: undefined })],
    ['the number could not be counted', run({ vouchersWithoutFiles: -1 })],
  ])('cannot tell while %s: nothing to show, and a dismissal is kept', async (_label, kept) => {
    enqueue(kept)
    await expect(detect()).resolves.toEqual({ unsettled: 'voucher_files_missing' })
    expect(findCalls('provider_consents', 'select')).toEqual([])
  })

  it('says a run that stopped waits for the reconnect, without a number, for any provider', async () => {
    enqueue(run({ provider: 'bokio', complete: false, needsReconnect: true, unreachableSources: [], vouchersWithoutFiles: undefined }))
    enqueue({ data: { id: 'consent-2' } })
    enqueue({ data: { role: 'owner' } })
    await expect(detect()).resolves.toMatchObject({
      id: 'voucher_files_missing:consent-2',
      severity: 'info',
      messageKey: 'voucher_files_stopped',
      messageParams: { provider: 'Bokio' },
      actionHref: '/import?mode=migration',
    })
  })

  it('stays quiet once the connection is removed', async () => {
    enqueue(run())
    enqueue({ data: null })
    enqueue({ data: { role: 'owner' } })
    await expect(detect()).resolves.toBeNull()
  })

  it.each(['viewer', 'invoicer', 'attester', null])('is not shown to someone who may not reconnect (%s)', async (role) => {
    enqueue(run())
    enqueue({ data: { id: 'consent-1' } })
    enqueue({ data: role ? { role } : null })
    await expect(detect()).resolves.toBeNull()
  })

  it('soft-fails to null on a failed read', async () => {
    enqueue({ data: null, error: { message: 'boom' } })
    await expect(detect()).resolves.toBeNull()
  })
})

// Before: a POS connection waiting for a person showed only on the Kassa page
// and in its settings.
describe('detectPosConnectionAction', () => {
  it('stays quiet when no active connection waits for a person', async () => {
    enqueue({ data: [] })
    await expect(detectPosConnectionAction(supabase, COMPANY)).resolves.toBeNull()
    expect(findCalls('pos_connections', 'eq')).toEqual([
      ['company_id', COMPANY],
      ['status', 'active'],
      ['health', 'action_required'],
    ])
  })

  it('names the one venue and links to the Kassa settings', async () => {
    enqueue({ data: [{ id: 'p1', venue_name: 'Restaurang Exempel' }] })
    await expect(detectPosConnectionAction(supabase, COMPANY)).resolves.toEqual({
      id: 'pos_connection_action:p1',
      category: 'pos_connection_action',
      severity: 'error',
      messageKey: 'pos_action_one',
      messageParams: { venue: 'Restaurang Exempel' },
      actionKey: 'pos_action_action',
      actionHref: '/settings/pos',
    })
  })

  it('folds several venues into one counted notice with an id stable across orderings', async () => {
    enqueue({ data: [{ id: 'p1', venue_name: 'A' }, { id: 'p2', venue_name: 'B' }] })
    const first = await detectPosConnectionAction(supabase, COMPANY)
    enqueue({ data: [{ id: 'p2', venue_name: 'B' }, { id: 'p1', venue_name: 'A' }] })
    const second = await detectPosConnectionAction(supabase, COMPANY)
    expect(first).toMatchObject({ messageKey: 'pos_action_many', messageParams: { count: 2 } })
    expect(first!.id).toMatch(/^pos_connection_action:2@[0-9a-f]{8}$/)
    expect(second!.id).toBe(first!.id)
  })

  it('soft-fails to null on query error', async () => {
    enqueue({ error: { message: 'boom' } })
    await expect(detectPosConnectionAction(supabase, COMPANY)).resolves.toBeNull()
  })

  it('has its wording in both locales', () => {
    // Read from disk: importing the two message files through the test
    // transform takes seconds on a loaded machine.
    for (const locale of ['sv', 'en']) {
      const { notices } = JSON.parse(readFileSync(`src/messages/${locale}.json`, 'utf8')) as { notices: Record<string, string> }
      for (const key of ['pos_action_one', 'pos_action_many', 'pos_action_action']) {
        expect(notices[key], `${locale}.${key}`).toBeTruthy()
      }
    }
  })
})

// Before: a top-up that stopped said so on the connection's own row only, and
// companies went on booking in Fortnox without their vouchers coming in.
describe('detectFortnoxTopupStopped', () => {
  const CHANGED_AT = '2026-08-10T09:00:00.000Z'
  const rows = (setting: object, run: object) => enqueue({ data: [
    { key: 'fortnox_topup', value: { enabled: true, consentId: 'c1', changedBy: USER, changedAt: CHANGED_AT, ...setting } },
    { key: 'fortnox_topup_run', value: { outcome: 'stopped', settingChangedAt: CHANGED_AT, ...run } },
  ] })
  const connection = (id: string | null, role: string) => {
    enqueue({ data: id ? { id } : null })
    enqueue({ data: { role } })
  }

  it('says so to a person who may book, and leads to the connection', async () => {
    rows({}, {})
    connection('c1', 'member')
    await expect(detectFortnoxTopupStopped(supabase, COMPANY, USER)).resolves.toEqual({
      id: `fortnox_topup_stopped:${CHANGED_AT}`,
      category: 'fortnox_topup_stopped',
      severity: 'error',
      messageKey: 'fortnox_topup_stopped',
      actionKey: 'fortnox_topup_stopped_action',
      actionHref: '/import?mode=migration',
    })
    expect(findCalls('extension_data', 'eq')).toEqual([['company_id', COMPANY], ['extension_id', 'arcim-migration']])
  })

  it.each([
    ['the connection it fetched through is gone', null, 'fortnox_topup_left_behind'],
    ['the connection it fetched through is still there beside a newer one', { id: 'c1' }, 'fortnox_topup_stopped'],
  ])('says it as it is when %s', async (_why, own, messageKey) => {
    rows({}, {})
    connection('c2', 'member')
    enqueue({ data: own })
    await expect(detectFortnoxTopupStopped(supabase, COMPANY, USER)).resolves.toMatchObject({ messageKey, actionKey: `${messageKey}_action` })
  })

  it.each([
    ['the night went well', {}, { outcome: 'added' }],
    ['one failed night is tried again', {}, { outcome: 'failed' }],
    ['it is switched off', { enabled: false }, {}],
    ['it was turned on again after the stop', { changedAt: '2026-08-11T09:00:00.000Z' }, {}],
  ])('is quiet when %s', async (_why, setting, run) => {
    rows(setting, run)
    await expect(detectFortnoxTopupStopped(supabase, COMPANY, USER)).resolves.toBeNull()
    expect(findCalls('provider_consents', 'eq')).toEqual([])
  })

  it('is quiet when it was never turned on', async () => {
    enqueue({ data: [] })
    await expect(detectFortnoxTopupStopped(supabase, COMPANY, USER)).resolves.toBeNull()
  })

  it.each([['Fortnox is disconnected', null, 'owner'], ['the person may not book', 'c1', 'viewer']])(
    'is quiet when %s', async (_why, id, role) => {
      rows({}, {})
      connection(id, role)
      await expect(detectFortnoxTopupStopped(supabase, COMPANY, USER)).resolves.toBeNull()
    })

  it('soft-fails to null on query error', async () => {
    enqueue({ error: { message: 'boom' } })
    await expect(detectFortnoxTopupStopped(supabase, COMPANY, USER)).resolves.toBeNull()
  })

  it('has its wording in both locales', () => {
    for (const locale of ['sv', 'en']) {
      const { notices } = JSON.parse(readFileSync(`src/messages/${locale}.json`, 'utf8')) as { notices: Record<string, string> }
      for (const key of ['fortnox_topup_stopped', 'fortnox_topup_stopped_action', 'fortnox_topup_left_behind', 'fortnox_topup_left_behind_action']) {
        expect(notices[key], `${locale}.${key}`).toBeTruthy()
      }
    }
  })
})

// Before: a Kivra connection the person started and never activated at Kivra
// waited without a word anywhere, and nothing from Kivra reached the Inkorg.
describe('detectKivraActivationWaiting', () => {
  const HOUR = 60 * 60 * 1000
  const startedAgo = (ms: number) => new Date(NOW.getTime() - ms).toISOString()

  it('reads only the waiting Kivra row of the company', async () => {
    enqueue({ data: null })
    await expect(detectKivraActivationWaiting(supabase, COMPANY, NOW)).resolves.toBeNull()
    expect(findCalls('digital_mailbox_connections', 'eq')).toEqual([
      ['company_id', COMPANY],
      ['provider', 'kivra'],
      ['receive_state', 'pending'],
    ])
  })

  it('stays quiet while the person may still be at Kivra', async () => {
    enqueue({ data: { id: 'k1', receive_connected_at: startedAgo(HOUR - 60_000), created_at: startedAgo(30 * 24 * HOUR) } })
    await expect(detectKivraActivationWaiting(supabase, COMPANY, NOW)).resolves.toBeNull()
  })

  it('says so once the attempt is an hour old, and leads to Kopplingar', async () => {
    const since = startedAgo(2 * HOUR)
    enqueue({ data: { id: 'k1', receive_connected_at: since, created_at: startedAgo(30 * 24 * HOUR) } })
    await expect(detectKivraActivationWaiting(supabase, COMPANY, NOW)).resolves.toEqual({
      id: `kivra_activation_waiting:k1:${since}`,
      category: 'kivra_activation_waiting',
      severity: 'warning',
      messageKey: 'kivra_waiting',
      actionKey: 'kivra_waiting_action',
      actionHref: '/settings/connections',
    })
  })

  it('falls back to when the row was created when the attempt has no start', async () => {
    enqueue({ data: { id: 'k1', receive_connected_at: null, created_at: startedAgo(3 * HOUR) } })
    await expect(detectKivraActivationWaiting(supabase, COMPANY, NOW)).resolves.toMatchObject({ category: 'kivra_activation_waiting' })
  })

  it('soft-fails to null on query error', async () => {
    enqueue({ error: { message: 'boom' } })
    await expect(detectKivraActivationWaiting(supabase, COMPANY, NOW)).resolves.toBeNull()
  })

  it('has its wording in both locales', () => {
    for (const locale of ['sv', 'en']) {
      const { notices } = JSON.parse(readFileSync(`src/messages/${locale}.json`, 'utf8')) as { notices: Record<string, string> }
      for (const key of ['kivra_waiting', 'kivra_waiting_action']) {
        expect(notices[key], `${locale}.${key}`).toBeTruthy()
      }
    }
  })
})

describe('detectMailConnectionBroken', () => {
  it('reads only the caller\'s own mailboxes of the company that are not working', async () => {
    enqueue({ data: [] })
    await expect(detectMailConnectionBroken(supabase, USER, COMPANY)).resolves.toBeNull()
    expect(findCalls('mail_connections', 'eq')).toEqual([
      ['company_id', COMPANY],
      ['connected_by', USER],
    ])
    expect(findCalls('mail_connections', 'neq')).toEqual([['status', 'active']])
    // Safe columns only: never a token.
    expect(String(findCall('mail_connections', 'select')?.[0])).not.toContain('token')
  })

  it('names the one mailbox that stopped, and leads to Vägar in to connect it again', async () => {
    enqueue({ data: [{ id: 'm1', email_address: 'anna@example.se', status: 'needs_reconsent' }] })
    await expect(detectMailConnectionBroken(supabase, USER, COMPANY)).resolves.toEqual({
      id: 'mail_connection_broken:m1=needs_reconsent',
      category: 'mail_connection_broken',
      severity: 'warning',
      messageKey: 'mail_connection_broken_one',
      messageParams: { address: 'anna@example.se' },
      actionKey: 'mail_connection_broken_action',
      actionHref: '/settings/ways-in',
    })
  })

  it('counts several, under one bounded id that does not depend on their order', async () => {
    const rows = [
      { id: 'm1', email_address: 'a@example.se', status: 'needs_reconsent' },
      { id: 'm2', email_address: 'b@example.se', status: 'revoked' },
    ]
    enqueue({ data: rows })
    const first = await detectMailConnectionBroken(supabase, USER, COMPANY)
    enqueue({ data: [...rows].reverse() })
    const second = await detectMailConnectionBroken(supabase, USER, COMPANY)
    expect(first).toMatchObject({ messageKey: 'mail_connection_broken_many', messageParams: { count: 2 } })
    expect(first?.id).toMatch(/^mail_connection_broken:2@[0-9a-f]{8}$/)
    expect(second?.id).toBe(first?.id)
  })

  it('soft-fails to null on query error', async () => {
    enqueue({ error: { message: 'boom' } })
    await expect(detectMailConnectionBroken(supabase, USER, COMPANY)).resolves.toBeNull()
  })

  it('has its wording in both locales, naming the address and nothing about reading', () => {
    for (const locale of ['sv', 'en']) {
      const { notices } = JSON.parse(readFileSync(`src/messages/${locale}.json`, 'utf8')) as { notices: Record<string, string> }
      for (const key of ['mail_connection_broken_one', 'mail_connection_broken_many', 'mail_connection_broken_action']) {
        expect(notices[key], `${locale}.${key}`).toBeTruthy()
      }
      expect(notices.mail_connection_broken_one).toContain('{address}')
    }
  })
})

describe('detectNoFiscalYear', () => {
  // The state a migration reset leaves behind: the replacement company has a
  // chart and its settings but no fiscal period, and its owner may book by
  // hand instead of importing again.
  it('points a company without any fiscal period at the fiscal year settings', async () => {
    enqueue({ data: null, count: 0 })
    await expect(detectNoFiscalYear(supabase, COMPANY)).resolves.toEqual({
      id: 'no_fiscal_year:0',
      category: 'no_fiscal_year',
      severity: 'warning',
      messageKey: 'no_fiscal_year',
      actionKey: 'no_fiscal_year_action',
      actionHref: '/settings/fiscal-years',
    })
    expect(findCall('fiscal_periods', 'eq')).toEqual(['company_id', COMPANY])
  })

  it('stays quiet once any fiscal period exists', async () => {
    enqueue({ data: null, count: 1 })
    await expect(detectNoFiscalYear(supabase, COMPANY)).resolves.toBeNull()
  })

  it('never reads a failed or missing count as "no fiscal year"', async () => {
    enqueue({ error: { message: 'boom' } })
    await expect(detectNoFiscalYear(supabase, COMPANY)).resolves.toBeNull()
    reset()
    enqueue({ data: null, count: null })
    await expect(detectNoFiscalYear(supabase, COMPANY)).resolves.toBeNull()
  })
})

describe('detectSkvUnexplained', () => {
  // NOW is 2026-08-19; the saldo was read that morning unless a test says otherwise.
  const latest = (unexplained: number | null, external: number | null = 1000, asOf = '2026-08-19T04:00:00Z') => ({
    key: 'skattekonto_reconciliation_latest',
    value: {
      as_of: asOf,
      computed_at: asOf,
      external_balance: external,
      ledger_balance: 900,
      unexplained_difference: unexplained,
      counts: { proposed: 0, unmatched_external: 1, unmatched_ledger: 0 },
    },
  })
  const connected = () => enqueue({ data: [{ id: 'token-1' }] })
  const notConnected = () => enqueue({ data: [] })

  it('returns null without a persisted summary or within tolerance', async () => {
    enqueue({ data: [] })
    await expect(detectSkvUnexplained(supabase, COMPANY, NOW)).resolves.toBeNull()
    reset()
    enqueue({ data: [latest(0.4)] })
    await expect(detectSkvUnexplained(supabase, COMPANY, NOW)).resolves.toBeNull()
  })

  it('surfaces the unexplained amount with a whole-krona discriminator and the reconciliation link', async () => {
    enqueue({ data: [latest(-1234.56)] })
    connected()
    const notice = await detectSkvUnexplained(supabase, COMPANY, NOW)
    expect(notice).toMatchObject({
      id: 'skv_unexplained:-1235',
      category: 'skv_unexplained',
      severity: 'warning',
      messageKey: 'skv_unexplained',
      actionKey: 'skv_unexplained_action',
      actionHref: '/reconciliation?account=skattekonto',
    })
    expect(String(notice?.messageParams?.amount)).toMatch(/1.?234/)
    expect(mockSupabase.from).toHaveBeenCalledWith('extension_data')
    expect(findCall('skatteverket_tokens', 'eq')).toEqual(['company_id', COMPANY])
  })

  it('honours the configured drift tolerance', async () => {
    enqueue({ data: [latest(40), { key: 'skattekonto_drift_tolerance', value: 50 }] })
    await expect(detectSkvUnexplained(supabase, COMPANY, NOW)).resolves.toBeNull()
  })

  // The summary is rewritten only by a successful sync: once the syncs stop,
  // its figure is history, by the reconciliation's own staleness rule.
  it('stays quiet on a summary whose saldo is older than the stale limit, and speaks on the last fresh day', async () => {
    enqueue({ data: [latest(500, 1000, '2026-08-11T04:00:00Z')] })
    connected()
    await expect(detectSkvUnexplained(supabase, COMPANY, NOW)).resolves.toBeNull()
    reset()
    enqueue({ data: [latest(500, 1000, '2026-08-12T04:00:00Z')] })
    connected()
    await expect(detectSkvUnexplained(supabase, COMPANY, NOW)).resolves.toMatchObject({ id: 'skv_unexplained:+500' })
  })

  it('stays quiet on a summary without a readable date', async () => {
    for (const asOf of ['', 'not a date']) {
      reset()
      enqueue({ data: [latest(500, 1000, asOf)] })
      connected()
      await expect(detectSkvUnexplained(supabase, COMPANY, NOW)).resolves.toBeNull()
    }
  })

  it('stays quiet for a company no longer connected to Skatteverket, however fresh the summary', async () => {
    enqueue({ data: [latest(500)] })
    notConnected()
    await expect(detectSkvUnexplained(supabase, COMPANY, NOW)).resolves.toBeNull()
    expect(ombudReadAccessMock).toHaveBeenCalledWith(COMPANY)
  })

  it('counts an ombud grant as a connection, like the reconciliation', async () => {
    enqueue({ data: [latest(500)] })
    notConnected()
    ombudReadAccessMock.mockResolvedValueOnce(true)
    await expect(detectSkvUnexplained(supabase, COMPANY, NOW)).resolves.toMatchObject({ id: 'skv_unexplained:+500' })
  })

  it('keeps the notice when the connection cannot be read: a failed read is never "not connected"', async () => {
    enqueue({ data: [latest(500)] })
    enqueue({ error: { message: 'boom' } })
    await expect(detectSkvUnexplained(supabase, COMPANY, NOW)).resolves.toMatchObject({ id: 'skv_unexplained:+500' })
  })

  it('soft-fails to null on a query error', async () => {
    enqueue({ error: { message: 'boom' } })
    await expect(detectSkvUnexplained(supabase, COMPANY, NOW)).resolves.toBeNull()
  })
})
