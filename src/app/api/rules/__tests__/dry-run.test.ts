import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NextResponse } from 'next/server'
import {
  createMockRequest,
  createQueuedMockSupabase,
  makeCategorizationTemplate,
  parseJsonResponse,
} from '@/tests/helpers'
import { normalizeCounterpartyName } from '@/lib/bookkeeping/counterparty-templates'
import type { RuleDryRun } from '@/lib/rules/dry-run'

const { supabase, enqueue, reset, findCalls } = createQueuedMockSupabase()
const requireAuthMock = vi.fn()

vi.mock('@/lib/auth/require-auth', () => ({
  requireAuth: (...args: unknown[]) => requireAuthMock(...args),
}))
vi.mock('@/lib/company/context', () => ({
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
}))
vi.mock('@/lib/auth/require-write', () => ({
  requireWritePermission: vi.fn().mockResolvedValue({ ok: true }),
}))
vi.mock('@/lib/init', () => ({ ensureInitialized: vi.fn() }))

import { GET } from '../[id]/dry-run/route'

const RULE_ID = '11111111-1111-4111-8111-111111111111'
const rule = makeCategorizationTemplate({
  id: RULE_ID,
  company_id: 'company-1',
  counterparty_name: normalizeCounterpartyName('Telia Sverige AB'),
  counterparty_aliases: [],
  debit_account: '6212',
  credit_account: '1930',
})

function bankRow(id: string, merchant: string, date: string) {
  return {
    id,
    date,
    description: merchant,
    original_description: merchant,
    merchant_name: merchant,
    amount: -499,
    currency: 'SEK',
    counterparty_account: null,
    cash_account_id: 'ca-1',
  }
}

const dryRun = (id = RULE_ID) =>
  GET(createMockRequest(`/api/rules/${id}/dry-run`), { params: Promise.resolve({ id }) })

const WRITES = ['insert', 'update', 'upsert', 'delete', 'rpc']

beforeEach(() => {
  vi.clearAllMocks()
  reset()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-11-30T12:00:00Z'))
  requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase })
})

afterEach(() => {
  vi.useRealTimers()
})

describe('GET /api/rules/[id]/dry-run', () => {
  it('returns 401 when not authenticated', async () => {
    requireAuthMock.mockResolvedValue({ error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) })
    const res = await dryRun()
    expect(res.status).toBe(401)
    expect(supabase.from).not.toHaveBeenCalled()
  })

  it('answers 404 for an id that is not a uuid, without a query', async () => {
    const res = await dryRun('nope')
    expect(res.status).toBe(404)
    expect(supabase.from).not.toHaveBeenCalled()
  })

  it('answers 404 for a rule of another company', async () => {
    enqueue({ data: null })
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await dryRun())
    expect(status).toBe(404)
    expect(body.error.code).toBe('NOT_FOUND')
    expect(findCalls('categorization_templates', 'eq')).toEqual([
      ['company_id', 'company-1'],
      ['id', RULE_ID],
    ])
    expect(findCalls('transactions', 'select')).toEqual([])
  })

  it('runs the rule over the last 12 months and holds each row it would take against its booking, writing nothing', async () => {
    enqueue({ data: rule })
    enqueue({
      data: [
        bankRow('tx-1', 'Telia Sverige AB', '2026-10-28'),
        bankRow('tx-2', 'Telia Sverige AB', '2026-09-28'),
        bankRow('tx-3', 'Telia Sverige AB', '2026-11-28'),
        bankRow('tx-4', 'Telia Sverige AB', '2026-08-28'),
        bankRow('tx-5', 'Clas Ohlson', '2026-10-01'),
      ],
    })
    // The company's active rules, read for the rows the rule alone matches.
    enqueue({ data: [rule] })
    enqueue({
      data: [
        { transaction_id: 'tx-1', journal_entry_id: 'je-1' },
        { transaction_id: 'tx-2', journal_entry_id: 'je-2' },
      ],
    })
    // Open work among the rows no verifikat books; tx-4 is private.
    enqueue({ data: [{ id: 'tx-3' }] })
    enqueue({
      data: [
        {
          id: 'je-1',
          voucher_series: 'A',
          voucher_number: 12,
          lines: [{ account_number: '6212' }, { account_number: '2641' }, { account_number: '1930' }],
        },
        {
          id: 'je-2',
          voucher_series: 'A',
          voucher_number: 40,
          lines: [{ account_number: '6540' }, { account_number: '1930' }],
        },
      ],
    })
    enqueue({ data: [{ id: 'ca-1', ledger_account: '1930' }] })

    const { status, body } = await parseJsonResponse<{ data: RuleDryRun }>(await dryRun())

    expect(status).toBe(200)
    expect(body.data).toEqual({
      from_date: '2025-12-01',
      to_date: '2026-11-30',
      rule_account: '6212',
      hits: 3,
      same: 1,
      different: 1,
      waiting: 1,
      differences: [
        {
          transaction_id: 'tx-2',
          date: '2026-09-28',
          description: 'Telia Sverige AB',
          amount: -499,
          currency: 'SEK',
          journal_entry_id: 'je-2',
          voucher: 'A40',
          booked_accounts: ['6540'],
        },
      ],
      more_differences: 0,
    })

    // Every read is the company's own, and the bank rows are bounded to the window.
    expect(findCalls('transactions', 'eq')).toContainEqual(['company_id', 'company-1'])
    expect(findCalls('transactions', 'gte')).toEqual([['date', '2025-12-01']])
    expect(findCalls('transactions', 'lte')).toEqual([['date', '2026-11-30']])
    expect(findCalls('transactions', 'range')).toEqual([[0, 999]])
    for (const table of ['bank_row_anchors', 'open_bank_rows', 'journal_entries', 'cash_accounts']) {
      expect(findCalls(table, 'eq')).toContainEqual(['company_id', 'company-1'])
    }
    expect(findCalls('bank_row_anchors', 'in')).toEqual([['transaction_id', ['tx-1', 'tx-2', 'tx-3', 'tx-4']]])
    expect(findCalls('open_bank_rows', 'in')).toEqual([['id', ['tx-3', 'tx-4']]])

    for (const table of ['categorization_templates', 'transactions', 'bank_row_anchors', 'journal_entries']) {
      for (const write of WRITES) expect(findCalls(table, write)).toEqual([])
    }
  })

  it('answers a rule that would have taken no row with zeros, reading nothing more', async () => {
    enqueue({ data: rule })
    enqueue({ data: [bankRow('tx-5', 'Clas Ohlson', '2026-10-01')] })

    const { status, body } = await parseJsonResponse<{ data: RuleDryRun }>(await dryRun())

    expect(status).toBe(200)
    expect(body.data).toMatchObject({ hits: 0, same: 0, different: 0, waiting: 0, differences: [] })
    expect(findCalls('bank_row_anchors', 'select')).toEqual([])
  })

  it('answers a failed read as an error, not as a dry run with nothing in it', async () => {
    enqueue({ data: rule })
    enqueue({ error: { code: '57014', message: 'canceling statement due to statement timeout' } })

    const res = await dryRun()

    expect(res.status).toBeGreaterThanOrEqual(500)
  })
})
