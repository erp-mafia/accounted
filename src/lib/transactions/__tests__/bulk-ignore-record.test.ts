/**
 * The record of bank rows ignored or restored many at a time: one audit_log
 * row per press, through the service role, read back by the
 * behandlingshistorik as one event. Never fails the press.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { auditRowToEvent } from '@/lib/reports/behandlingshistorik'
import type { AuditLogEntry } from '@/types'

const insert = vi.fn()
vi.mock('@/lib/supabase/server', () => ({
  createServiceClient: () => ({ from: (table: string) => ({ insert: (row: unknown) => insert(table, row) }) }),
}))

const { logError } = vi.hoisted(() => ({ logError: vi.fn() }))
vi.mock('@/lib/logger', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/logger')>()),
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: logError }),
}))

const getActor = vi.fn()
vi.mock('@/lib/bookkeeping/actor-context', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/bookkeeping/actor-context')>()),
  getActor: () => getActor(),
}))

import { recordBulkIgnore, type BulkIgnorePress } from '../bulk-ignore-record'
import { sumBankRows } from '../bank-row-sums'

const PRESS: BulkIgnorePress = { userId: 'user-1', reason: 'previous_system', date: '2026-03-31' }
const ROWS = [
  { id: 'tx-2', date: '2026-03-17', amount: -730.43, currency: 'SEK' },
  { id: 'tx-1', date: '2026-03-09', amount: -12000, currency: 'SEK' },
  { id: 'tx-3', date: '2026-03-31', amount: 1200, currency: null },
]

/** The row as audit_log answers it, read by the report. */
const eventOf = (row: Record<string, unknown>) =>
  auditRowToEvent({ id: 'audit-1', created_at: '2026-06-01T09:00:00Z', ...row } as unknown as AuditLogEntry, {
    rattelseMetadataAt: new Map(),
    entryById: new Map(),
    userLabels: new Map([['user-2', 'Bo Ek']]),
  })

beforeEach(() => {
  vi.clearAllMocks()
  insert.mockResolvedValue({ error: null })
  getActor.mockReturnValue({ type: 'user', userId: 'user-1' })
})

describe('sumBankRows', () => {
  it('keeps money out and money in apart, to the öre, so two opposite movements never read as nothing', () => {
    expect(sumBankRows([
      { amount: -12000, currency: 'SEK' },
      { amount: 12000, currency: 'SEK' },
      { amount: -0.1, currency: 'SEK' },
      { amount: -0.2, currency: 'SEK' },
    ])).toEqual([{ currency: 'SEK', amount_out: 12000.3, amount_in: 12000 }])
  })

  it('never adds two currencies, reads a missing one as SEK, and sums numeric strings', () => {
    expect(sumBankRows([
      { amount: '-10.50', currency: 'EUR' },
      { amount: -100, currency: null },
      { amount: -50, currency: 'sek' },
    ])).toEqual([
      { currency: 'EUR', amount_out: 10.5, amount_in: 0 },
      { currency: 'SEK', amount_out: 150, amount_in: 0 },
    ])
  })

  it('no rows, no sums', () => {
    expect(sumBankRows([])).toEqual([])
  })
})

describe('recordBulkIgnore', () => {
  it('writes one row with who, how many, what they add up to and which rows', async () => {
    await recordBulkIgnore('company-1', { ...PRESS, cashAccountId: 'acct-1' }, true, ROWS)

    expect(insert).toHaveBeenCalledTimes(1)
    expect(insert).toHaveBeenCalledWith('audit_log', {
      user_id: 'user-1',
      company_id: 'company-1',
      action: 'UPDATE',
      table_name: 'transactions',
      record_id: null,
      actor_id: 'user-1',
      actor_type: 'user',
      actor_label: null,
      old_state: { is_ignored: false },
      new_state: {
        is_ignored: true,
        bulk_reason: 'previous_system',
        bulk_date: '2026-03-31',
        cash_account_id: 'acct-1',
        row_count: 3,
        first_date: '2026-03-09',
        last_date: '2026-03-31',
        sums: [{ currency: 'SEK', amount_out: 12730.43, amount_in: 1200 }],
        transaction_ids: ['tx-2', 'tx-1', 'tx-3'],
      },
      description: 'Ignored 3 bank rows at once (previous_system, 2026-03-31)',
    })
  })

  it('names the credential an agent pressed with, beside the person it acts for', async () => {
    getActor.mockReturnValue({ type: 'mcp_oauth', label: 'Claude', userId: 'user-1' })
    await recordBulkIgnore('company-1', { userId: 'user-1', reason: 'before_date', date: '2026-04-01' }, false, ROWS)
    expect(insert.mock.calls[0][1]).toMatchObject({
      user_id: 'user-1',
      actor_type: 'mcp_oauth',
      actor_label: 'Claude',
      old_state: { is_ignored: true },
      new_state: { is_ignored: false, bulk_reason: 'before_date' },
    })
  })

  it('never stores a person\'s own label, an e-mail on the approval door', async () => {
    getActor.mockReturnValue({ type: 'user', label: 'anna@example.se', userId: 'user-1' })
    await recordBulkIgnore('company-1', PRESS, true, ROWS)
    expect(insert.mock.calls[0][1]).toMatchObject({ user_id: 'user-1', actor_type: 'user', actor_label: null })
  })

  it('writes nothing for a press that changed no row', async () => {
    await recordBulkIgnore('company-1', PRESS, true, [])
    expect(insert).not.toHaveBeenCalled()
  })

  it('never fails the press: a refused or thrown insert is logged at error level', async () => {
    insert.mockResolvedValueOnce({ error: { message: 'denied', code: '42501' } })
    await expect(recordBulkIgnore('company-1', PRESS, true, ROWS)).resolves.toBeUndefined()
    insert.mockRejectedValueOnce(new Error('network'))
    await expect(recordBulkIgnore('company-1', PRESS, true, ROWS)).resolves.toBeUndefined()
    expect(logError).toHaveBeenCalledTimes(2)
    expect(logError.mock.calls[0][2]).toMatchObject({
      companyId: 'company-1',
      userId: 'user-1',
      count: 3,
      transactionIds: ['tx-2', 'tx-1', 'tx-3'],
      code: '42501',
    })
  })
})

describe('the record in the behandlingshistorik', () => {
  const written = async (press: BulkIgnorePress, ignored: boolean, rows = ROWS) => {
    await recordBulkIgnore('company-1', press, ignored, rows)
    return eventOf(insert.mock.calls[0][1])
  }

  it('is one event with who, when, the count and the sums', async () => {
    expect(await written(PRESS, true)).toMatchObject({
      occurred_at: '2026-06-01T09:00:00.000Z',
      category: 'beslut',
      code: 'bank_rows.ignored',
      event: 'Bankrader ignorerade',
      object: '3 bankrader',
      actor: { type: 'user', user_id: 'user-1' },
      details: [
        'Urval: bokförda i tidigare system, till och med 2026-03-31',
        'Daterade: 2026-03-09 till 2026-03-31',
        `Belopp ut: ${(12730.43).toLocaleString('sv-SE')} SEK`,
        `Belopp in: ${(1200).toLocaleString('sv-SE', { minimumFractionDigits: 2 })} SEK`,
      ],
    })
  })

  it('a restore is an event of its own', async () => {
    expect(await written({ userId: 'user-1', reason: 'before_date', date: '2026-04-01' }, false)).toMatchObject({
      code: 'bank_rows.restored',
      event: 'Ignorerade bankrader återställda',
      details: expect.arrayContaining(['Urval: daterade före 2026-04-01']),
    })
  })

  it('names the agent that proposed it, and for whom, beside the person who approved it', async () => {
    const proposedBy = { pending_operation_id: 'op-1', user_id: 'user-2', actor_type: 'mcp_oauth', actor_label: 'Claude' }
    const event = await written({ userId: 'user-1', reason: 'before_date', date: '2026-04-01', proposedBy }, true)
    expect(insert.mock.calls[0][1]).toMatchObject({ new_state: { proposed_by: proposedBy } })
    expect(event).toMatchObject({ actor: { type: 'user', user_id: 'user-1' } })
    expect(event?.details.at(-1)).toBe('Föreslaget av: Claude åt Bo Ek')
  })

  it('one row and one day read as one, and money that did not move is not named', async () => {
    const event = await written({ userId: 'user-1', reason: 'books_start', date: '2026-12-01' }, true, [ROWS[1]])
    expect(event?.object).toBe('1 bankrad')
    expect(event?.details.slice(0, 2)).toEqual(['Urval: daterade före bokföringens start här 2026-12-01', 'Daterade: 2026-03-09'])
    expect(event?.details).toHaveLength(3)
  })
})
