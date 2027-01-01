/**
 * The reconciliation services answer null for an account key they cannot
 * resolve, and the MCP tools used to turn every null into the same
 * `Unknown account_key` string. An agent evaluation (brief 2026-09-16, F6)
 * hit it for "skattekonto" before Skatteverket was connected and had to guess
 * why. One helper now explains the null: the skattekonto cause by name, and
 * for any other key the keys that do exist.
 *
 * Each answer is coded: as plain errors they reached agents as UNKNOWN_ERROR
 * ("Något gick fel. Försök igen."), and agents retried (19 calls in 3
 * companies for a skattekonto with nothing fetched, 2026-09-23..28).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const listMock = vi.fn()
const tokenMock = vi.fn()
const ombudMock = vi.fn()
vi.mock('@/lib/reconciliation/service', () => ({
  readReconciliationAccounts: (...args: unknown[]) => listMock(...args),
}))
vi.mock('@/extensions/general/skatteverket/lib/resolve-auth', () => ({
  findCompanyTokenUserOrThrow: (...args: unknown[]) => tokenMock(...args),
}))
vi.mock('@/lib/skatteverket/ombud-access', () => ({
  skatteverketOmbudReadAccessOrThrow: (...args: unknown[]) => ombudMock(...args),
}))

import {
  unknownAccountKeyError,
  SKATTEKONTO_CONNECTION_EXPIRED_MESSAGE,
  SKATTEKONTO_NO_ACCOUNT_MESSAGE,
  SKATTEKONTO_NOT_AUTHORIZED_MESSAGE,
  SKATTEKONTO_NOT_CONNECTED_MESSAGE,
  SKATTEKONTO_NOT_SYNCED_MESSAGE,
} from '../reconciliation-key-error'
import { toToolError } from '../tool-result'
import sv from '@/messages/sv.json'

/** What the last fetch left on file (extension_data, skattekonto_unavailable). */
let onFile: { data: { value: unknown } | null; error: { message: string } | null }
const refused = (reason: 'no_account' | 'not_authorized') => ({
  data: { value: { reason, since: '2026-10-27T13:14:17.151Z', checkedAt: '2026-12-23T23:00:10.276Z' } },
  error: null,
})
const supabase = {
  from: (table: string) => {
    const filters: Record<string, unknown> = {}
    const read = {
      select: () => read,
      eq: (column: string, value: unknown) => {
        filters[column] = value
        return read
      },
      maybeSingle: async () =>
        table === 'extension_data' && filters.key === 'skattekonto_unavailable' && filters.company_id === COMPANY
          ? onFile
          : { data: null, error: null },
    }
    return read
  },
} as never
const COMPANY = 'company-1'
const BANK_KEY = 'bank:22222222-2222-4222-8222-222222222222'

const list = (keys: string[], failedReads: string[] = []) => ({ accounts: keys.map((account_key) => ({ account_key })), failed_reads: failedReads })

/** The envelope an agent receives for the thrown error. */
const envelope = (error: Error) => toToolError(error, { toolName: 'gnubok_get_reconciliation_status' }).error

describe('unknownAccountKeyError', () => {
  beforeEach(() => {
    listMock.mockReset()
    tokenMock.mockReset().mockResolvedValue(null)
    ombudMock.mockReset().mockResolvedValue(false)
    onFile = { data: null, error: null }
  })

  it('skattekonto without a Skatteverket token: SKATTEVERKET_NOT_CONNECTED, saying how to connect', async () => {
    tokenMock.mockResolvedValue(null)
    const error = await unknownAccountKeyError(supabase, COMPANY, 'skattekonto')
    expect(error.message).toBe(SKATTEKONTO_NOT_CONNECTED_MESSAGE)
    expect(error.message).toContain('gnubok_connect_skatteverket')
    expect(tokenMock).toHaveBeenCalledWith(supabase, COMPANY)
    expect(listMock).not.toHaveBeenCalled()
    expect(envelope(error)).toMatchObject({
      code: 'SKATTEVERKET_NOT_CONNECTED',
      message_sv: SKATTEKONTO_NOT_CONNECTED_MESSAGE,
      retryable: false,
      remediation: { description: expect.stringMatching(/BankID/) },
    })
  })

  it('skattekonto with a live token but no fetched rows yet: SKATTEKONTO_NOT_SYNCED, the one retryable answer', async () => {
    tokenMock.mockResolvedValue({ userId: 'user-1', needsReconsent: false })
    const error = await unknownAccountKeyError(supabase, COMPANY, 'skattekonto')
    expect(error.message).toBe(SKATTEKONTO_NOT_SYNCED_MESSAGE)
    expect(envelope(error)).toMatchObject({
      code: 'SKATTEKONTO_NOT_SYNCED',
      // thrown_message_sv: the thrower's sentence, account_key included, survives.
      message_sv: SKATTEKONTO_NOT_SYNCED_MESSAGE,
      retryable: true,
      remediation: { tool: 'gnubok_connect_skatteverket' },
    })
  })

  it('skattekonto whose only token needs reconsent: SKATTEVERKET_NOT_CONNECTED, never "wait for the first fetch"', async () => {
    // Two of the three companies told "connected, not fetched yet" had a
    // connection flagged needs_reconsent weeks earlier: no fetch was coming,
    // and one agent asked 13 times in a day.
    tokenMock.mockResolvedValue({ userId: 'user-1', needsReconsent: true })
    const error = await unknownAccountKeyError(supabase, COMPANY, 'skattekonto')
    expect(error.message).toBe(SKATTEKONTO_CONNECTION_EXPIRED_MESSAGE)
    expect(error.message).toContain('gnubok_connect_skatteverket')
    expect(envelope(error)).toMatchObject({ code: 'SKATTEVERKET_NOT_CONNECTED', retryable: false })
  })

  // A statement file fills the skattekonto without any connection
  // (lib/import/skattekonto-file), and an agent told only to connect could
  // not say where the user's file goes.
  it.each([
    ['never connected', null],
    ['connection expired', { userId: 'user-1', needsReconsent: true }],
  ])('%s: the statement file is named as the other way in, with its place in the app', async (_what, token) => {
    tokenMock.mockResolvedValue(token)
    const told = envelope(await unknownAccountKeyError(supabase, COMPANY, 'skattekonto'))
    // The app's own labels: a renamed menu fails here, not at the user.
    const path = [sv.nav.bookkeeping, sv.nav.v3_import, sv.import.skattekonto_title].join(' → ')
    expect(told.message_sv).toContain(path)
    expect(told.remediation).toMatchObject({
      description: expect.stringContaining(path),
      tool: 'gnubok_connect_skatteverket',
    })
  })

  it.each([
    ['the login', () => tokenMock.mockRejectedValue(new Error('boom'))],
    ['the ombud grant', () => ombudMock.mockRejectedValue(new Error('boom'))],
    ["Skatteverket's last answer", () => { onFile = { data: null, error: { message: 'boom' } } }],
  ])('a failing read of %s is said, and worth asking again: never that Skatteverket is not connected', async (_what, fail) => {
    fail()
    const error = await unknownAccountKeyError(supabase, COMPANY, 'skattekonto')
    expect(error.message).toMatch(/could not be read just now/)
    expect(envelope(error)).toMatchObject({ code: 'TRANSIENT_ERROR', retryable: true })
  })

  it('read by Accounted as ombud, nothing fetched yet: never told to sign in, also when a login has expired', async () => {
    ombudMock.mockResolvedValue(true)
    for (const token of [null, { userId: 'user-1', needsReconsent: true }]) {
      tokenMock.mockResolvedValue(token)
      const error = await unknownAccountKeyError(supabase, COMPANY, 'skattekonto')
      expect(error.message).toBe(SKATTEKONTO_NOT_SYNCED_MESSAGE)
      const told = envelope(error)
      expect(told).toMatchObject({ code: 'SKATTEKONTO_NOT_SYNCED', retryable: true, remediation: { description: expect.stringMatching(/nobody needs to sign in/) } })
      expect(told.remediation).not.toHaveProperty('tool')
    }
    expect(ombudMock).toHaveBeenCalledWith(COMPANY)
  })

  it('Skatteverket has no skattekonto for the company yet: said as it is, with nothing to connect or wait for', async () => {
    onFile = refused('no_account')
    for (const [ombud, token] of [[true, null], [false, { userId: 'user-1', needsReconsent: false }]] as const) {
      ombudMock.mockResolvedValue(ombud)
      tokenMock.mockResolvedValue(token)
      const error = await unknownAccountKeyError(supabase, COMPANY, 'skattekonto')
      expect(error.message).toBe(SKATTEKONTO_NO_ACCOUNT_MESSAGE)
      const told = envelope(error)
      expect(told).toMatchObject({ code: 'SKATTEKONTO_UNAVAILABLE', message_sv: SKATTEKONTO_NO_ACCOUNT_MESSAGE, retryable: false })
      expect(told.remediation).not.toHaveProperty('tool')
    }
  })

  it('the person who connected may not read the skattekonto: who has to connect instead', async () => {
    onFile = refused('not_authorized')
    tokenMock.mockResolvedValue({ userId: 'user-1', needsReconsent: false })
    const error = await unknownAccountKeyError(supabase, COMPANY, 'skattekonto')
    expect(error.message).toBe(SKATTEKONTO_NOT_AUTHORIZED_MESSAGE)
    expect(envelope(error)).toMatchObject({
      code: 'SKATTEKONTO_UNAVAILABLE',
      message_sv: SKATTEKONTO_NOT_AUTHORIZED_MESSAGE,
      retryable: false,
      remediation: { tool: 'gnubok_connect_skatteverket' },
    })

    // Another person has connected since: Skatteverket has not been asked about that login.
    tokenMock.mockResolvedValue({ userId: 'user-2', needsReconsent: false, createdAt: '2026-12-24T07:00:00.123456+00:00' })
    expect((await unknownAccountKeyError(supabase, COMPANY, 'skattekonto')).message).toBe(SKATTEKONTO_NOT_SYNCED_MESSAGE)
    tokenMock.mockResolvedValue({ userId: 'user-2', needsReconsent: false, createdAt: '2026-12-23T22:00:00.123456+00:00' })
    expect((await unknownAccountKeyError(supabase, COMPANY, 'skattekonto')).message).toBe(SKATTEKONTO_NOT_AUTHORIZED_MESSAGE)

    // The ombud grant came after: the next fetch does not run on that login.
    ombudMock.mockResolvedValue(true)
    expect((await unknownAccountKeyError(supabase, COMPANY, 'skattekonto')).message).toBe(SKATTEKONTO_NOT_SYNCED_MESSAGE)
  })

  it('an answer from a connection that is gone is old: the connection is named first', async () => {
    for (const reason of ['no_account', 'not_authorized'] as const) {
      onFile = refused(reason)
      tokenMock.mockResolvedValue({ userId: 'user-1', needsReconsent: true })
      expect((await unknownAccountKeyError(supabase, COMPANY, 'skattekonto')).message).toBe(SKATTEKONTO_CONNECTION_EXPIRED_MESSAGE)
      tokenMock.mockResolvedValue(null)
      expect((await unknownAccountKeyError(supabase, COMPANY, 'skattekonto')).message).toBe(SKATTEKONTO_NOT_CONNECTED_MESSAGE)
    }
  })

  it('a well-formed key the company lacks: VALIDATION_ERROR listing the keys that exist', async () => {
    listMock.mockResolvedValue(list([BANK_KEY, 'manual:1930']))
    const error = await unknownAccountKeyError(supabase, COMPANY, 'manual:1510')
    expect(error.message).toBe(
      `Unknown account_key "manual:1510" for this company. Known keys: ${BANK_KEY}, manual:1930.`,
    )
    expect(listMock).toHaveBeenCalledWith(supabase, COMPANY, { withStatus: false })
    expect(tokenMock).not.toHaveBeenCalled()
    expect(envelope(error)).toMatchObject({
      code: 'VALIDATION_ERROR',
      message_en: expect.stringContaining(BANK_KEY),
      retryable: false,
    })
  })

  it('a malformed key: adds the format and, with nothing to list, what to connect', async () => {
    listMock.mockResolvedValue(list([]))
    const error = await unknownAccountKeyError(supabase, COMPANY, '1930')
    expect(error.message).toBe(
      'Unknown account_key "1930" for this company. Format: "skattekonto", "bank:<cash_account_id>" or "manual:<BAS>". No reconciliation accounts yet: connect a bank or Skatteverket, or use manual:<BAS>.',
    )
    expect(envelope(error).code).toBe('VALIDATION_ERROR')
  })

  it('no account_key at all: says it is required and lists the keys, never "undefined"', async () => {
    // Replays gnubok_reconcile_match / gnubok_list_reconciliation_items called
    // without account_key (15 calls, 2026-10-29..11-12).
    listMock.mockResolvedValue(list([BANK_KEY, 'skattekonto']))
    for (const missing of [undefined, null, '', '  ']) {
      const error = await unknownAccountKeyError(supabase, COMPANY, missing)
      expect(error.message).toBe(
        `account_key is required. Format: "skattekonto", "bank:<cash_account_id>" or "manual:<BAS>". Known keys: ${BANK_KEY}, skattekonto.`,
      )
      expect(error.message).not.toContain('undefined')
      expect(envelope(error)).toMatchObject({ code: 'VALIDATION_ERROR', retryable: false })
    }
    expect(tokenMock).not.toHaveBeenCalled()
  })

  it('an account_key that is no string is named as sent, not as missing', async () => {
    listMock.mockResolvedValue(list([BANK_KEY]))
    const error = await unknownAccountKeyError(supabase, COMPANY, 1930)
    expect(error.message).toBe(
      `account_key must be a string (got 1930). Format: "skattekonto", "bank:<cash_account_id>" or "manual:<BAS>". Known keys: ${BANK_KEY}.`,
    )
    expect(envelope(error).code).toBe('VALIDATION_ERROR')
  })

  it('a failing listing still answers with the unknown-key error, and never that there are no accounts', async () => {
    const unread = 'Unknown account_key "manual:1510" for this company. The reconciliation accounts could not be read just now: try again, or use manual:<BAS>.'
    listMock.mockRejectedValue(new Error('boom'))
    const error = await unknownAccountKeyError(supabase, COMPANY, 'manual:1510')
    expect(error.message).toBe(unread)
    expect(envelope(error).code).toBe('VALIDATION_ERROR')

    listMock.mockResolvedValue(list([], ['manual']))
    expect((await unknownAccountKeyError(supabase, COMPANY, 'manual:1510')).message).toBe(unread)
  })

  it('says there may be more keys when some accounts could not be read', async () => {
    listMock.mockResolvedValue(list([BANK_KEY], ['manual']))
    expect((await unknownAccountKeyError(supabase, COMPANY, 'manual:1510')).message).toBe(
      `Unknown account_key "manual:1510" for this company. Known keys: ${BANK_KEY}. Some accounts could not be read just now, so there may be more.`,
    )
    // An account can be in the list for its sign-off alone.
    listMock.mockResolvedValue(list([BANK_KEY], ['signoffs']))
    expect((await unknownAccountKeyError(supabase, COMPANY, 'manual:1510')).message).toMatch(/so there may be more\.$/)
    // A status that could not be read costs no account.
    listMock.mockResolvedValue(list([BANK_KEY], ['account_status']))
    expect((await unknownAccountKeyError(supabase, COMPANY, 'manual:1510')).message).toMatch(/Known keys: bank:[0-9-]+\.$/)
  })
})
