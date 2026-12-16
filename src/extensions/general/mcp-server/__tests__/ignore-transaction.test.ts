/**
 * Unit tests for gnubok_ignore_transaction (issue #1661): registration,
 * scope/risk/catalog wiring, the booked-row refusal through the shared core,
 * and staging (dry run + persisted). Executor-side coverage
 * (commitIgnoreTransaction) lives in
 * lib/pending-operations/__tests__/ignore-transaction-executor.test.ts.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { tools, isDefaultCatalogTool } from '../server'
import { RECOMMENDED_WORKFLOW_LOADOUTS } from '../recommended-tools'
import { TOOL_SCOPE_MAP } from '@/lib/auth/api-keys'
import { OPERATION_RISK_TIERS } from '@/lib/pending-operations/risk-tiers'
import { getStructuredError } from '@/lib/errors/get-structured-error'

const tool = tools.find((t) => t.name === 'gnubok_ignore_transaction')!

const TX_ID = '00000000-0000-4000-8000-0000000000aa'
const TX_ROW = {
  id: TX_ID,
  description: 'SWISH DUBBLETT',
  merchant_name: null,
  amount: -250,
  currency: 'SEK',
  date: '2025-11-15',
  is_ignored: false,
}
const CORE_ROW = { id: TX_ID, journal_entry_id: null, is_booked: false, is_ignored: false }

const noopSupabase = { from: vi.fn() } as never

/** Tool fetch + shared-core fetch. */
function enqueueUnbooked(
  enqueue: (r: { data?: unknown; error?: unknown }) => void,
  overrides: { tool?: Record<string, unknown>; core?: Record<string, unknown> } = {},
) {
  enqueue({ data: { ...TX_ROW, ...overrides.tool } })
  enqueue({ data: { ...CORE_ROW, ...overrides.core } })
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('gnubok_ignore_transaction: registration', () => {
  it('is registered in the DEFAULT catalog (a search-only write is uncallable on Claude.ai)', () => {
    expect(tool).toBeDefined()
    expect(isDefaultCatalogTool(tool)).toBe(true)
    expect((tool.inputSchema as { additionalProperties?: boolean }).additionalProperties).toBe(false)
    expect((tool.inputSchema as { required?: string[] }).required).toEqual(['transaction_id'])
    const out = tool.outputSchema as { properties?: Record<string, unknown>; required?: string[] }
    expect(out?.required).toContain('staged')
    expect(tool.description).toMatch(/TX_CATEGORIZE_PRIVATE_PERIOD_LOCKED/)
  })

  it('is mapped to transactions:write and the low risk tier', () => {
    expect(TOOL_SCOPE_MAP.gnubok_ignore_transaction).toBe('transactions:write')
    expect(OPERATION_RISK_TIERS.ignore_transaction).toBe('low')
  })

  it('is part of the categorize, close-period and reconcile loadouts', () => {
    const byWorkflow = new Map(RECOMMENDED_WORKFLOW_LOADOUTS.map((l) => [l.workflow, l.tools]))
    for (const workflow of ['categorize_month', 'close_period', 'reconcile_month']) {
      expect(byWorkflow.get(workflow), workflow).toContain('gnubok_ignore_transaction')
    }
  })
})

describe('gnubok_ignore_transaction: validation gates', () => {
  it('rejects a missing transaction_id before any DB call', async () => {
    await expect(
      tool.execute({ transaction_id: '' }, 'company-1', 'user-1', noopSupabase),
    ).rejects.toThrow(/transaction_id/)
    expect((noopSupabase as { from: ReturnType<typeof vi.fn> }).from).not.toHaveBeenCalled()
  })

  it('rejects with NOT_FOUND when the id is neither a bank transaction nor a skattekonto row of this company', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: null }) // transactions
    enqueue({ data: null }) // skattekonto_transactions
    await expect(
      tool.execute({ transaction_id: TX_ID }, 'company-1', 'user-1', supabase as never),
    ).rejects.toMatchObject({ code: 'NOT_FOUND', message: expect.stringMatching(/no skattekonto row/i) })
    expect(findCalls('pending_operations', 'insert')).toEqual([])
  })

  it('refuses a directly booked row with TX_IGNORE_ALREADY_BOOKED, as a code and not only in the text', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: TX_ROW })
    enqueue({ data: { ...CORE_ROW, journal_entry_id: 'je-1', is_booked: true } })
    await expect(
      tool.execute({ transaction_id: TX_ID }, 'company-1', 'user-1', supabase as never),
    ).rejects.toMatchObject({ code: 'TX_IGNORE_ALREADY_BOOKED', message: expect.stringMatching(/TX_IGNORE_ALREADY_BOOKED/) })
    expect(findCalls('pending_operations', 'insert')).toEqual([])
  })

  it('stages a row whose pointer names a verifikat no longer posted: the commit releases the pointer with the flag', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueueUnbooked(enqueue, { core: { journal_entry_id: 'je-reversed' } })
    enqueue({ data: null }) // company_settings
    enqueue({ data: null }) // fiscal_periods
    enqueue({ data: { id: 'op-1' }, error: null }) // pending_operations insert

    const result = (await tool.execute(
      { transaction_id: TX_ID },
      'company-1', 'user-1', supabase as never, { type: 'user' },
    )) as { staged: boolean }

    expect(result.staged).toBe(true)
    expect(findCalls('pending_operations', 'insert')).toHaveLength(1)
  })

  it('refuses a row booked with no pointer (a voucher link, a payment allocation)', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: TX_ROW })
    enqueue({ data: { ...CORE_ROW, is_booked: true } })
    await expect(
      tool.execute({ transaction_id: TX_ID }, 'company-1', 'user-1', supabase as never),
    ).rejects.toThrow(/TX_IGNORE_ALREADY_BOOKED/)
    expect(findCalls('pending_operations', 'insert')).toEqual([])
  })
})

describe('gnubok_ignore_transaction: staging', () => {
  it('dry run previews the flip, marks period lock as not applicable, and writes nothing', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueueUnbooked(enqueue)
    enqueue({ data: null }) // resolvePeriodStatusForDate: company_settings
    enqueue({ data: null }) // resolvePeriodStatusForDate: fiscal_periods

    const result = (await tool.execute(
      { transaction_id: TX_ID, dry_run: true },
      'company-1', 'user-1', supabase as never, { type: 'user' },
    )) as { staged: boolean; dry_run?: boolean; risk_level: string; preview: Record<string, unknown> }

    expect(result.staged).toBe(false)
    expect(result.dry_run).toBe(true)
    expect(result.risk_level).toBe('low')
    expect(result.preview).toMatchObject({
      transaction_id: TX_ID,
      transaction_description: 'SWISH DUBBLETT',
      amount: -250,
      currently_ignored: false,
      will_be_ignored: true,
      already_in_state: false,
      writes_verifikat: false,
      period_lock_applies: false,
    })
    expect(findCalls('transactions', 'update')).toEqual([])
    expect(findCalls('pending_operations', 'insert')).toEqual([])
  })

  it('stages an ignore_transaction operation with { transaction_id, ignored: true } params', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueueUnbooked(enqueue)
    enqueue({ data: null }) // company_settings
    enqueue({ data: null }) // fiscal_periods
    enqueue({ data: { id: 'op-1' }, error: null }) // pending_operations insert

    const result = (await tool.execute(
      { transaction_id: TX_ID },
      'company-1', 'user-1', supabase as never, { type: 'user' },
    )) as { staged: boolean; operation_id?: string; next?: { tool: string } }

    expect(result.staged).toBe(true)
    expect(result.operation_id).toBe('op-1')
    expect(result.next?.tool).toBe('gnubok_list_uncategorized_transactions')
    const inserts = findCalls('pending_operations', 'insert')
    expect(inserts).toHaveLength(1)
    expect(inserts[0][0]).toMatchObject({
      operation_type: 'ignore_transaction',
      title: 'Ignorera transaktion: SWISH DUBBLETT',
      params: { transaction_id: TX_ID, ignored: true },
    })
    // Staging never flips the flag itself: that is the executor's job.
    expect(findCalls('transactions', 'update')).toEqual([])
  })

  it('restore: true stages ignored: false without the booked check and points back at categorize', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: { ...TX_ROW, is_ignored: true } }) // tool fetch
    enqueue({ data: { ...CORE_ROW, is_ignored: true } }) // core fetch
    enqueue({ data: null }) // company_settings
    enqueue({ data: null }) // fiscal_periods
    enqueue({ data: { id: 'op-2' }, error: null }) // insert

    const result = (await tool.execute(
      { transaction_id: TX_ID, restore: true },
      'company-1', 'user-1', supabase as never, { type: 'user' },
    )) as { staged: boolean; preview: Record<string, unknown>; next?: { tool: string } }

    expect(result.staged).toBe(true)
    expect(result.preview).toMatchObject({ currently_ignored: true, will_be_ignored: false })
    expect(result.next?.tool).toBe('gnubok_categorize_transaction')
    expect(findCalls('transaction_voucher_links', 'select')).toEqual([])
    expect(findCalls('pending_operations', 'insert')[0][0]).toMatchObject({
      title: 'Återställ ignorerad transaktion: SWISH DUBBLETT',
      params: { transaction_id: TX_ID, ignored: false },
    })
  })
})

const SKV_ID = '00000000-0000-4000-8000-0000000000bb'
const SKV_ROW = {
  id: SKV_ID,
  transaktionsdatum: '2026-04-04',
  transaktionstext: 'Slutlig skatt',
  belopp_skatteverket: '-80803.00',
  journal_entry_id: null,
  is_ignored: false,
}

describe('gnubok_ignore_transaction: a skattekonto item_id (crm#1178)', () => {
  it('stages ignore_transaction with the qualified skattekonto_transaction_id, never as a transaction_id', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: null }) // transactions: not a bank row
    enqueue({ data: SKV_ROW }) // skattekonto_transactions
    enqueue({ data: null }) // company_settings
    enqueue({ data: null }) // fiscal_periods
    enqueue({ data: { id: 'op-3' }, error: null }) // insert

    const result = (await tool.execute(
      { transaction_id: SKV_ID },
      'company-1', 'user-1', supabase as never, { type: 'user' },
    )) as { staged: boolean; preview: Record<string, unknown>; next?: { tool: string; args?: Record<string, unknown> } }

    expect(result.staged).toBe(true)
    expect(result.preview).toMatchObject({
      skattekonto_transaction_id: SKV_ID,
      account_key: 'skattekonto',
      amount: -80803,
      currently_ignored: false,
      will_be_ignored: true,
      writes_verifikat: false,
    })
    expect(result.preview).not.toHaveProperty('transaction_id')
    expect(result.next).toMatchObject({ tool: 'gnubok_get_reconciliation_status', args: { account_key: 'skattekonto' } })
    expect(findCalls('pending_operations', 'insert')[0][0]).toMatchObject({
      operation_type: 'ignore_transaction',
      title: 'Ignorera skattekontohändelse: Slutlig skatt',
      params: { skattekonto_transaction_id: SKV_ID, ignored: true },
    })
    // Staging never flips the flag itself.
    expect(findCalls('skattekonto_transactions', 'update')).toEqual([])
  })

  it('dry run previews and writes nothing', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: null })
    enqueue({ data: SKV_ROW })
    enqueue({ data: null })
    enqueue({ data: null })

    const result = (await tool.execute(
      { transaction_id: SKV_ID, dry_run: true },
      'company-1', 'user-1', supabase as never, { type: 'user' },
    )) as { staged: boolean; dry_run?: boolean }

    expect(result.staged).toBe(false)
    expect(result.dry_run).toBe(true)
    expect(findCalls('pending_operations', 'insert')).toEqual([])
  })

  it('refuses a linked skattekonto row and names the unlink tool', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: null })
    enqueue({ data: { ...SKV_ROW, journal_entry_id: 'je-1' } })

    await expect(
      tool.execute({ transaction_id: SKV_ID }, 'company-1', 'user-1', supabase as never),
    ).rejects.toMatchObject({
      code: 'TX_IGNORE_ALREADY_BOOKED',
      remediation: { tool: 'gnubok_reconcile_unmatch', args: { account_key: 'skattekonto', external_id: SKV_ID } },
    })
    expect(findCalls('pending_operations', 'insert')).toEqual([])
  })

  it('refuses a Kronofogden-only row, naming the cause in both languages', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: null })
    enqueue({ data: { ...SKV_ROW, status: 'kronofogden', belopp_skatteverket: 0 } })

    const refusal = await tool
      .execute({ transaction_id: SKV_ID }, 'company-1', 'user-1', supabase as never)
      .then(() => null, (err: unknown) => err)
    expect(refusal).toMatchObject({ code: 'TRANSACTION_NOT_FOUND' })
    const structured = getStructuredError(refusal)
    expect(structured.message_sv).toBe('Händelsen hör till Kronofogden, inte till Skatteverket, och hanteras inte här.')
    expect(structured.message_en).toMatch(/event at Kronofogden, not at Skatteverket/)
    expect(findCalls('pending_operations', 'insert')).toEqual([])
  })

  it('restore: true stages ignored: false on an ignored row', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: null })
    enqueue({ data: { ...SKV_ROW, is_ignored: true } })
    enqueue({ data: null })
    enqueue({ data: null })
    enqueue({ data: { id: 'op-4' }, error: null })

    await tool.execute({ transaction_id: SKV_ID, restore: true }, 'company-1', 'user-1', supabase as never, { type: 'user' })

    expect(findCalls('pending_operations', 'insert')[0][0]).toMatchObject({
      title: 'Återställ ignorerad skattekontohändelse: Slutlig skatt',
      params: { skattekonto_transaction_id: SKV_ID, ignored: false },
    })
  })
})
