import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createRowsMockSupabase, createTableMockSupabase } from '@/tests/helpers'

const { warn } = vi.hoisted(() => ({ warn: vi.fn() }))
vi.mock('@/lib/logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn, error: warn, debug: vi.fn(), child() { return this } }),
}))

import { listReturnsToSign } from '../categories'
import { readReturnsToSign } from '../returns-to-sign'

const COMPANY = 'company-1'
const NOW = new Date('2026-12-24T05:00:00Z')

type Row = Record<string, unknown>
const row = (over: Row): Row => ({ company_id: COMPANY, ...over })

/** What the extension stores: the state as JSON text. */
const stored = (key: string, value: unknown) => row({ extension_id: 'skatteverket', key, value })
const vatState = (over: Row = {}) =>
  stored('submission_202609', JSON.stringify({
    status: 'draft_locked', lockedAt: '2026-12-08T10:00:00Z', kvittenserAtLock: [],
    periodType: 'quarterly', year: 2026, period: 3, ...over,
  }))
const look = (created_at: string, over: Row = {}) =>
  row({ endpoint: 'inlamnat', redovisningsperiod: '202609', outcome: 'ok', response_status: 404, user_id: null, created_at, ...over })
const deadline = (over: Row = {}) =>
  row({
    id: 'deadline-1', tax_deadline_type: 'moms_quarterly', tax_period: '2026-Q3', due_date: '2026-11-12',
    status: 'overdue', is_completed: false, dismissed_at: null, ...over,
  })

const agiState = (over: Row = {}) =>
  stored('agi_submission_202611', JSON.stringify({ status: 'awaiting_signing', updatedAt: '2026-12-08T10:00:00Z', ...over }))
const declaration = (over: Row = {}) =>
  row({
    period_year: 2026, period_month: 11, status: 'pending_signature', salary_run_id: 'run-1', salary_run_ids: null,
    total_tax: 9000, total_avgifter: 12000, ...over,
  })
/** The run whose declaration was sent on 8 December: generated just before. */
const salaryRun = (over: Row = {}) =>
  row({
    id: 'run-1', status: 'booked', period_year: 2026, period_month: 11, payment_date: '2026-11-25',
    agi_generated_at: '2026-12-08T09:59:00Z', agi_submitted_at: null, ...over,
  })
const synced = (at: string) => stored('skattekonto_last_synced_at', at)
const kontoRow = (transaktionstext: string, status = 'booked') =>
  row({ id: transaktionstext, transaktionstext, status, transaktionsdatum: '2026-12-14', belopp_skatteverket: -100 })
const agiDeadline = (over: Row = {}) =>
  deadline({ tax_deadline_type: 'arbetsgivardeklaration', tax_period: '2026-11', due_date: '2026-12-14', ...over })

function books(tables: Record<string, Row[]>): SupabaseClient {
  const { supabase } = createRowsMockSupabase({
    company_settings: [row({
      entity_type: 'aktiebolag', moms_period: 'quarterly', fiscal_year_start_month: 1,
      vat_registered: true, vat_taxable_base_over_40m: false,
    })],
    extension_data: [], skatteverket_api_audit_log: [], deadlines: [], agi_declarations: [],
    skattekonto_transactions: [], agi_kvittenser: [], salary_runs: [],
    ...tables,
  })
  return supabase as unknown as SupabaseClient
}
const read = (tables: Record<string, Row[]>) => readReturnsToSign(books(tables), COMPANY, NOW)

beforeEach(() => vi.clearAllMocks())

describe('a momsdeklaration locked for signing', () => {
  const looked = [look('2026-12-24T04:00:00Z')]

  it('is one row with its period, due day, deletion day and page, without any deadline row for the period', async () => {
    expect(await read({ extension_data: [vatState()], skatteverket_api_audit_log: looked })).toEqual([
      {
        kind: 'vat', period_type: 'quarterly', year: 2026, period: 3, tax_period: '2026-Q3', correction: false,
        due_date: '2026-11-12', deleted_on: '2027-01-07', sign_by: '2026-11-12', deadline_ids: [],
        href: '/reports/vat-declaration?sign=2026-Q3',
      },
    ])
  })

  it('stands in for the deadline row that asks for the same period', async () => {
    const tables = { extension_data: [vatState()], skatteverket_api_audit_log: looked }
    expect(await read({ ...tables, deadlines: [deadline()] })).toMatchObject([{ deadline_ids: ['deadline-1'] }])
    // Not in Att göra yet: there is nothing to stand in for.
    expect(await read({ ...tables, deadlines: [deadline({ status: 'upcoming' })] })).toMatchObject([{ deadline_ids: [] }])
  })

  it('is to be signed by the day Skatteverket deletes it when that comes first', async () => {
    const [item] = await read({
      extension_data: [vatState()], skatteverket_api_audit_log: looked, deadlines: [deadline({ due_date: '2027-02-12' })],
    })
    expect(item).toMatchObject({ due_date: '2027-02-12', deleted_on: '2027-01-07', sign_by: '2027-01-07' })
  })

  it.each([
    ['nobody has looked', []],
    ['the last look is older than six hours', [look('2026-12-23T22:59:00Z')]],
    ['the look was refused', [look('2026-12-24T04:00:00Z', { outcome: 'auth_error', response_status: 429 })]],
    ['the last look found a filing', [look('2026-12-24T02:00:00Z'), look('2026-12-24T04:00:00Z', { response_status: 200 })]],
    ['the look was at another period', [look('2026-12-24T04:00:00Z', { redovisningsperiod: '202612' })]],
  ])('is not told when %s: it may be signed', async (_when, looks) => {
    expect(await read({ extension_data: [vatState()], skatteverket_api_audit_log: looks })).toEqual([])
  })

  it('is told only by a look half a day after the lock', async () => {
    const state = vatState({ lockedAt: '2026-12-23T18:00:00Z' })
    expect(await read({ extension_data: [state], skatteverket_api_audit_log: looked })).toEqual([])
    const early = vatState({ lockedAt: '2026-12-23T16:00:00Z' })
    expect(await read({ extension_data: [early], skatteverket_api_audit_log: looked })).toHaveLength(1)
  })

  it.each([
    ['signed', { status: 'signed' }],
    ['unlocked, a draft again', { status: 'draft_saved' }],
    ['older than Skatteverket keeps a draft', { lockedAt: '2026-11-24T04:00:00Z' }],
    ['stored without its period', { periodType: undefined }],
  ])('is not told once it is %s', async (_what, over) => {
    expect(await read({ extension_data: [vatState(over)], skatteverket_api_audit_log: looked })).toEqual([])
  })

  it.each([
    ['completed', { is_completed: true, status: 'submitted' }],
    ['dismissed', { dismissed_at: '2026-12-20T10:00:00Z' }],
  ])('is not told when the deadline of its period is %s', async (_what, over) => {
    expect(await read({ extension_data: [vatState()], skatteverket_api_audit_log: looked, deadlines: [deadline(over)] })).toEqual([])
  })

  it('that corrects a filed period has no due day, and the completed deadline does not hide it', async () => {
    const tables = {
      extension_data: [vatState({ kvittenserAtLock: ['kv-1'] })],
      skatteverket_api_audit_log: [look('2026-12-24T04:00:00Z', { response_status: 200 })],
      deadlines: [deadline({ is_completed: true, status: 'submitted' })],
    }
    expect(await read(tables)).toMatchObject([
      { correction: true, due_date: null, deleted_on: '2027-01-07', sign_by: '2027-01-07', deadline_ids: [] },
    ])
  })

  it('that corrects a filed period is not told on a look someone made: it may have found the correction signed', async () => {
    const looks = [
      look('2026-12-24T02:30:00Z', { response_status: 200 }),
      look('2026-12-24T04:00:00Z', { response_status: 200, user_id: 'user-1' }),
    ]
    expect(await read({ extension_data: [vatState({ kvittenserAtLock: ['kv-1'] })], skatteverket_api_audit_log: looks })).toEqual([])
    // A first return needs no such care: nothing on file is nothing on file, whoever asked.
    const none = [look('2026-12-24T04:00:00Z', { user_id: 'user-1' })]
    expect(await read({ extension_data: [vatState()], skatteverket_api_audit_log: none })).toHaveLength(1)
  })
})

describe('an arbetsgivardeklaration with a signing link', () => {
  const waiting = {
    extension_data: [agiState(), synced('2026-12-23T16:00:00Z')],
    agi_declarations: [declaration()],
    salary_runs: [salaryRun()],
    skattekonto_transactions: [kontoRow('Arbetsgivaravgift okt 2026')],
  }

  it('is one row with its period, due day and salary run, and names no deletion day', async () => {
    expect(await read(waiting)).toEqual([
      {
        kind: 'agi', period_type: 'monthly', year: 2026, period: 11, tax_period: '2026-11', correction: false,
        // 12 December 2026 is a Saturday.
        due_date: '2026-12-14', deleted_on: null, sign_by: '2026-12-14', deadline_ids: [], href: '/salary/runs/run-1',
      },
    ])
  })

  it('is told when the file was made twice before it was sent, which marks the declaration as a correction', async () => {
    expect(await read({ ...waiting, agi_declarations: [declaration({ is_correction: true })] })).toHaveLength(1)
  })

  it.each([
    ['is corrected: it has other figures', { status: 'corrected' }],
    ['is not booked: its page has no signing link', { status: 'approved' }],
    ['has had its declaration made anew since', { agi_generated_at: '2026-12-09T08:00:00Z' }],
    ['is filed', { agi_submitted_at: '2026-12-08T11:00:00Z' }],
  ])('is not told when its salary run %s', async (_what, over) => {
    expect(await read({ ...waiting, salary_runs: [salaryRun(over)] })).toEqual([])
  })

  it('is not told when its salary run is gone', async () => {
    expect(await read({ ...waiting, agi_declarations: [declaration({ salary_run_id: null })] })).toEqual([])
    expect(await read({ ...waiting, salary_runs: [] })).toEqual([])
  })

  it('of several salary runs is told only while it says what all of them say', async () => {
    const both = { ...waiting, agi_declarations: [declaration({ salary_run_ids: ['run-1', 'run-2'] })] }
    expect(await read({ ...both, salary_runs: [salaryRun(), salaryRun({ id: 'run-2' })] })).toHaveLength(1)
    expect(await read({ ...both, salary_runs: [salaryRun(), salaryRun({ id: 'run-2', status: 'corrected' })] })).toEqual([])
  })

  it('stands in for the deadline row that asks for the same month', async () => {
    expect(await read({ ...waiting, deadlines: [agiDeadline()] })).toMatchObject([{ deadline_ids: ['deadline-1'] }])
  })

  it.each([
    ['booked', kontoRow('Avdragen skatt nov 2026')],
    ['still to be booked', kontoRow('Arbetsgivaravgift nov 2026', 'upcoming')],
    ['as a beslut', kontoRow('Beslut 261215 arbetsgivaravgift nov 2026')],
  ])('is not told once the skattekonto shows its month, %s', async (_how, shown) => {
    expect(await read({ ...waiting, skattekonto_transactions: [...waiting.skattekonto_transactions, shown] })).toEqual([])
  })

  it('is not told on a skattekonto that has never shown one: a missing month says nothing there', async () => {
    expect(await read({ ...waiting, skattekonto_transactions: [kontoRow('Moms okt 2026')] })).toEqual([])
  })

  it.each([
    ['was never read', []],
    ['was last read within three days of the upload', [synced('2026-12-11T09:00:00Z')]],
    ['was last read more than two days ago', [synced('2026-12-22T04:00:00Z')]],
  ])('is not told when the skattekonto %s: it may be signed', async (_when, stamp) => {
    expect(await read({ ...waiting, extension_data: [agiState(), ...stamp] })).toEqual([])
  })

  it('is told only by a reading three days after the upload', async () => {
    const uploaded = (updatedAt: string) => ({ ...waiting, extension_data: [agiState({ updatedAt }), synced('2026-12-23T16:00:00Z')] })
    expect(await read(uploaded('2026-12-20T17:00:00Z'))).toEqual([])
    expect(await read(uploaded('2026-12-20T15:00:00Z'))).toHaveLength(1)
  })

  it.each([
    ['filed', { status: 'submitted' }],
    ['made anew and not uploaded', { status: 'draft' }],
    ['without anything to pay, which the skattekonto never shows', { total_tax: 0, total_avgifter: 0 }],
  ])('is not told when it is %s', async (_what, over) => {
    expect(await read({ ...waiting, agi_declarations: [declaration(over)] })).toEqual([])
  })

  it('is not told when a kvittens is on file for the month: a correction waits, and the skattekonto cannot tell when it is signed', async () => {
    expect(await read({ ...waiting, agi_kvittenser: [row({ id: 'kv-1', period_year: 2026, period_month: 11 })] })).toEqual([])
  })

  it('is not told once it is unlocked', async () => {
    expect(await read({ ...waiting, extension_data: [synced('2026-12-23T16:00:00Z')] })).toEqual([])
  })

  it.each([
    ['completed', { is_completed: true, status: 'submitted' }],
    ['dismissed', { dismissed_at: '2026-12-20T10:00:00Z' }],
  ])('is not told when the deadline of its month is %s', async (_what, over) => {
    expect(await read({ ...waiting, deadlines: [agiDeadline(over)] })).toEqual([])
  })
})

describe('the list', () => {
  it('has the most pressing first', async () => {
    const items = await read({
      extension_data: [agiState(), synced('2026-12-23T16:00:00Z'), vatState()],
      skatteverket_api_audit_log: [look('2026-12-24T04:00:00Z')],
      agi_declarations: [declaration()],
      salary_runs: [salaryRun()],
      skattekonto_transactions: [kontoRow('Arbetsgivaravgift okt 2026')],
    })
    expect(items.map((item) => [item.kind, item.sign_by])).toEqual([['vat', '2026-11-12'], ['agi', '2026-12-14']])
  })

  it('is empty, and says so in the log, when something cannot be read', async () => {
    const { supabase, setTable } = createTableMockSupabase()
    setTable('extension_data', { data: null, error: { message: 'timeout', code: '57014' } })
    expect(await listReturnsToSign(supabase as unknown as SupabaseClient, COMPANY, NOW)).toEqual([])
    expect(warn).toHaveBeenCalled()
  })
})
