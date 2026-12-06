/**
 * archiveCustomers (../archive-many.ts): many customer cards under one
 * approval, each through archiveCustomer (../archive.ts), the rule of
 * Arkivera on the customer card, and each answered on its own row.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'
import { createLogger } from '@/lib/logger'
import { archiveCustomers } from '../archive-many'

const COMPANY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const FREE = '11111111-1111-4111-8111-111111111111'
const OWES = '22222222-2222-4222-8222-222222222222'
const ARCHIVED = '33333333-3333-4333-8333-333333333333'
const FOREIGN = '44444444-4444-4444-8444-444444444444'

const CARDS = [
  { id: FREE, name: 'Fri AB', customer_number: '101', archived_at: null },
  { id: OWES, name: 'Skuld AB', customer_number: '102', archived_at: null },
  { id: ARCHIVED, name: 'Arkiv AB', customer_number: '103', archived_at: '2026-11-01T10:00:00Z' },
]

type Call = { method: string; args: unknown[] }
const customerOf = (calls: Call[]) => calls.find((c) => c.method === 'eq' && c.args[0] === 'customer_id')?.args[1]

function setup(owing: Record<string, number> = { [OWES]: 2 }) {
  const mock = createTableMockSupabase()
  mock.setTable('customers', (calls) => {
    if (calls.some((c) => c.method === 'update')) {
      const id = calls.find((c) => c.method === 'eq' && c.args[0] === 'id')?.args[1]
      return { data: { id } }
    }
    const ids = (calls.find((c) => c.method === 'in')?.args[1] ?? []) as string[]
    return { data: CARDS.filter((card) => ids.includes(card.id)) }
  })
  mock.setTable('invoices', (calls) => ({ count: owing[String(customerOf(calls))] ?? 0 }))
  mock.setTable('recurring_invoice_schedules', { count: 0 })
  mock.setTable('autogiro_mandates', { count: 0 })
  const ctx = { supabase: mock.supabase as never, companyId: COMPANY_ID, log: createLogger('test') }
  return { ...mock, ctx }
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('archiveCustomers: dry run', () => {
  it('names the cards that will be archived, answers every other card on its row, and writes nothing', async () => {
    const { ctx, findCall, findCalls } = setup()

    const outcome = await archiveCustomers(ctx, [FREE, OWES, ARCHIVED, FOREIGN, FREE], { dryRun: true })

    expect(outcome.ok && outcome.dryRun).toBe(true)
    if (!outcome.ok || !outcome.dryRun) return
    expect(outcome.preview).toMatchObject({ archive_count: 1, skip_count: 3, customer_names: ['Fri AB'] })
    expect(outcome.preview.customers).toEqual([
      { customer_id: FREE, name: 'Fri AB', customer_number: '101', outcome: 'archive', code: null, details: null, archived_at: null },
      {
        customer_id: OWES,
        name: 'Skuld AB',
        customer_number: '102',
        outcome: 'refused',
        code: 'CUSTOMER_HAS_INVOICES',
        details: { open_invoice_count: 2 },
        archived_at: null,
      },
      {
        customer_id: ARCHIVED,
        name: 'Arkiv AB',
        customer_number: '103',
        outcome: 'already_archived',
        code: null,
        details: null,
        archived_at: '2026-11-01T10:00:00Z',
      },
      { customer_id: FOREIGN, name: null, customer_number: null, outcome: 'refused', code: 'CUSTOMER_NOT_FOUND', details: null, archived_at: null },
    ])
    expect(findCall('customers', 'update')).toBeUndefined()
    // The cards are the company's: the read and every rule count filter on it.
    expect(findCalls('customers', 'eq')).toContainEqual(['company_id', COMPANY_ID])
    expect(findCalls('invoices', 'eq')).toContainEqual(['company_id', COMPANY_ID])
  })

  it('leaves skip_count out when every card will be archived', async () => {
    const { ctx } = setup()

    const outcome = await archiveCustomers(ctx, [FREE], { dryRun: true })

    expect(outcome).toMatchObject({ ok: true, dryRun: true, preview: { archive_count: 1, customer_names: ['Fri AB'] } })
    if (!outcome.ok || !outcome.dryRun) return
    expect(outcome.preview).not.toHaveProperty('skip_count')
  })

  it('answers a single card its own refusal, in the words of Arkivera', async () => {
    const { ctx } = setup()

    const outcome = await archiveCustomers(ctx, [OWES], { dryRun: true })

    expect(outcome).toEqual({
      ok: false,
      code: 'CUSTOMER_HAS_INVOICES',
      details: { customer_id: OWES, open_invoice_count: 2 },
      messageSv: 'Kunden har fakturor som inte är betalda eller krediterade och kan inte arkiveras förrän de är det.',
      messageEn: 'The customer has invoices that are not paid or credited and cannot be archived until they are.',
    })
  })

  it('answers CUSTOMER_NOT_FOUND for a single card that is not the company\'s', async () => {
    const { ctx } = setup()

    const outcome = await archiveCustomers(ctx, [FOREIGN], { dryRun: true })

    expect(outcome).toEqual({ ok: false, code: 'CUSTOMER_NOT_FOUND', details: { customer_id: FOREIGN } })
  })

  it('refuses with CUSTOMERS_NONE_TO_ARCHIVE and every row when no card would change', async () => {
    const { ctx } = setup()

    const outcome = await archiveCustomers(ctx, [OWES, ARCHIVED], { dryRun: true })

    expect(outcome).toMatchObject({ ok: false, code: 'CUSTOMERS_NONE_TO_ARCHIVE' })
    if (outcome.ok) return
    expect((outcome.details?.customers as { outcome: string }[]).map((row) => row.outcome)).toEqual(['refused', 'already_archived'])
  })

  it('fails as a whole, staging nothing, when a card cannot be checked', async () => {
    const { ctx, setTable } = setup()
    const error = { code: '57014', message: 'canceling statement due to statement timeout' }
    setTable('autogiro_mandates', { error })

    const outcome = await archiveCustomers(ctx, [FREE], { dryRun: true })

    expect(outcome).toEqual({ ok: false, code: 'UNKNOWN_ERROR', error })
  })
})

describe('archiveCustomers: commit', () => {
  it('archives the cards the rule lets through and answers each on its row', async () => {
    const { ctx, findCalls } = setup()

    const outcome = await archiveCustomers(ctx, [FREE, OWES], { dryRun: false })

    expect(outcome.ok && !outcome.dryRun).toBe(true)
    if (!outcome.ok || outcome.dryRun) return
    expect(outcome.data.archived_count).toBe(1)
    expect(outcome.data.skipped_count).toBe(1)
    const [free, owes] = outcome.data.customers
    expect(free).toMatchObject({ customer_id: FREE, outcome: 'archived', code: null })
    expect(free.archived_at).toMatch(/^\d{4}-\d{2}-\d{2}T/)
    expect(owes).toMatchObject({ customer_id: OWES, outcome: 'refused', code: 'CUSTOMER_HAS_INVOICES' })
    // Only the free card is written, on the company-scoped row.
    expect(findCalls('customers', 'update')).toEqual([[{ archived_at: free.archived_at }]])
  })

  it('refuses a single card that gained an owed invoice since it was staged, writing nothing', async () => {
    const { ctx, findCall } = setup({ [FREE]: 1 })

    const outcome = await archiveCustomers(ctx, [FREE], { dryRun: false })

    expect(outcome).toMatchObject({ ok: false, code: 'CUSTOMER_HAS_INVOICES', details: { customer_id: FREE, open_invoice_count: 1 } })
    expect(findCall('customers', 'update')).toBeUndefined()
  })
})
