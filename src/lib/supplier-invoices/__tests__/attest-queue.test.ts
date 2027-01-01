import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createRowsMockSupabase, createTableMockSupabase } from '@/tests/helpers'

/**
 * What the attest page shows (attest-queue.ts) and the read under it
 * (attest-due.ts): every invoice that waits for the person, a page at a
 * time, and a failed read that is told as one.
 */

vi.mock('../attest-service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../attest-service')>()),
  loadAttestPeople: async (_s: unknown, _companyId: string, ids: string[]) => new Map(ids.map((id) => [id, { user_id: id, name: id, email: null }])),
}))

import { loadSupplierInvoiceAttestsDue } from '../attest-due'
import { ATTEST_QUEUE_PAGE, describeAttestQueue, invoiceAwaitsAttestOf } from '../attest-queue'

type Row = Record<string, unknown>

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const invoice = (n: number, overrides: Row = {}): Row => ({
  id: uuid(n),
  company_id: 'c1',
  user_id: 'alex',
  supplier_id: 's1',
  status: 'registered',
  approved_at: null,
  is_credit_note: false,
  currency: 'SEK',
  total: 1000,
  total_sek: null,
  exchange_rate: null,
  supplier_invoice_number: `F-${n}`,
  arrival_number: n,
  invoice_date: '2026-12-01',
  due_date: '2999-01-01',
  remaining_amount: 1000,
  document_id: null,
  supplier: { name: 'Möbelfirman AB' },
  ...overrides,
})

// The policy read filters its embedded substitutions by day, which the rows mock reads as columns of the row itself.
const RUNNING = { 'company_attest_substitutes.starts_on': '2000-01-01', 'company_attest_substitutes.ends_on': '2999-12-31' }
const policy = (overrides: Row = {}): Row => ({
  company_id: 'c1',
  enabled: true,
  threshold_amount: null,
  mode: 'any',
  attesters: ['kim'],
  preparer_may_attest: false,
  updated_by: null,
  updated_at: null,
  ...RUNNING,
  ...overrides,
})

const MEMBERS: Row[] = [
  { company_id: 'c1', user_id: 'kim', role: 'attester' },
  { company_id: 'c1', user_id: 'alex', role: 'member' },
]

const client = (overrides: Record<string, Row[]> = {}) =>
  createRowsMockSupabase({
    company_attest_policies: [policy()],
    company_attest_limits: [],
    company_settings: [{ company_id: 'c1', accounting_method: 'accrual' }],
    companies: [{ id: 'c1', name: 'Kundbolaget AB' }],
    company_members: MEMBERS,
    supplier_invoices: [invoice(1)],
    supplier_invoice_attestations: [],
    ...overrides,
  }).supabase as never

const NOT_CHOSEN = { attests: false, waiting: 0, invoices: [] }

describe('describeAttestQueue', () => {
  beforeEach(() => vi.clearAllMocks())

  it('shows the invoices that wait for the attester, soonest due first', async () => {
    const page = await describeAttestQueue(
      client({
        supplier_invoices: [
          invoice(1, { due_date: '2999-03-01' }),
          invoice(2, { due_date: '2999-01-01' }),
          invoice(3, { approved_at: '2026-12-02T10:00:00Z', status: 'approved' }),
          invoice(4, { is_credit_note: true }),
          invoice(5, { status: 'paid' }),
          invoice(6, { user_id: 'kim' }),
          invoice(7, { company_id: 'c2' }),
        ],
      }),
      'c1',
      'kim',
    )
    expect(page.attests).toBe(true)
    expect(page.waiting).toBe(2)
    expect(page.invoices.map((i) => i.id)).toEqual([uuid(2), uuid(1)])
    expect(page.invoices[0]).toMatchObject({ state: 'open', may_approve: true, may_reject: true, rejection: null })
  })

  it('lists a page at a time and says how many wait in all, past the row cap of one read', async () => {
    const page = await describeAttestQueue(client({ supplier_invoices: Array.from({ length: 1203 }, (_, i) => invoice(i + 1)) }), 'c1', 'kim')
    expect(page.waiting).toBe(1203)
    expect(page.invoices).toHaveLength(ATTEST_QUEUE_PAGE)
    expect(page.invoices[0].id).toBe(uuid(1))
  })

  it('tells an attester nobody has chosen apart from one with nothing waiting', async () => {
    expect(await describeAttestQueue(client({ supplier_invoices: [] }), 'c1', 'kim')).toEqual({ attests: true, waiting: 0, invoices: [] })
    expect(await describeAttestQueue(client({ company_attest_policies: [policy({ attesters: ['alex'] })] }), 'c1', 'kim')).toEqual(NOT_CHOSEN)
    expect(await describeAttestQueue(client({ company_attest_policies: [policy({ enabled: false })] }), 'c1', 'kim')).toEqual(NOT_CHOSEN)
    expect(await describeAttestQueue(client({ company_attest_policies: [] }), 'c1', 'kim')).toEqual(NOT_CHOSEN)
  })

  it('shows nothing to someone the policy names whose role cannot attest, or who has left', async () => {
    expect(await describeAttestQueue(client({ company_members: [{ company_id: 'c1', user_id: 'kim', role: 'invoicer' }] }), 'c1', 'kim')).toEqual(NOT_CHOSEN)
    expect(await describeAttestQueue(client({ company_members: [{ company_id: 'c1', user_id: 'alex', role: 'owner' }] }), 'c1', 'kim')).toEqual(NOT_CHOSEN)
  })

  it('leaves out what the person has approved while another attester remains', async () => {
    const both = {
      company_attest_policies: [policy({ mode: 'all', attesters: ['kim', 'eva'] })],
      company_members: [...MEMBERS, { company_id: 'c1', user_id: 'eva', role: 'member' }],
      supplier_invoice_attestations: [
        { id: 'a-1', company_id: 'c1', supplier_invoice_id: uuid(1), user_id: 'kim', decision: 'approved', decided_at: '2026-12-02T10:00:00Z' },
      ],
    }
    expect((await describeAttestQueue(client(both), 'c1', 'kim')).waiting).toBe(0)
    expect((await describeAttestQueue(client(both), 'c1', 'eva')).waiting).toBe(1)
  })
})

describe('an invoice someone rejected', () => {
  const rejection = { id: 'r-1', company_id: 'c1', supplier_invoice_id: uuid(1), user_id: 'kim', decision: 'rejected', comment: 'Fel konto', decided_at: '2026-12-02T10:00:00Z' }
  // Kim keeps the books here and registered the invoice, so a correction would be Kim's too.
  const writer = { company_members: [{ company_id: 'c1', user_id: 'kim', role: 'member' }], supplier_invoices: [invoice(1, { user_id: 'kim' })] }

  it('is not on the page while it waits to be corrected, not even for the person who is to correct it', async () => {
    expect(await describeAttestQueue(client({ supplier_invoice_attestations: [rejection] }), 'c1', 'kim')).toEqual({ attests: true, waiting: 0, invoices: [] })
    const mine = client({ ...writer, supplier_invoice_attestations: [rejection] })
    expect((await loadSupplierInvoiceAttestsDue(mine, 'c1', 'kim')).due).toMatchObject([{ supplier_invoice_id: uuid(1), rejected: { comment: 'Fel konto' } }])
    expect((await describeAttestQueue(mine, 'c1', 'kim')).waiting).toBe(0)
    expect(await invoiceAwaitsAttestOf(mine, 'c1', 'kim', uuid(1))).toBe(false)
  })

  it('is back once it is sent for attest again, and says who rejected it and why', async () => {
    const sent = { ...rejection, resubmitted_at: '2026-12-03T10:00:00Z', resubmitted_by: 'alex' }
    const page = await describeAttestQueue(client({ supplier_invoice_attestations: [sent] }), 'c1', 'kim')
    expect(page.invoices).toMatchObject([{ id: uuid(1), state: 'open', rejection: { own: true, comment: 'Fel konto' } }])
  })

  it('never puts a correction on the attest role, also when nobody else keeps the books', async () => {
    const only = client({ company_members: [{ company_id: 'c1', user_id: 'kim', role: 'attester' }], supplier_invoice_attestations: [rejection] })
    expect(await loadSupplierInvoiceAttestsDue(only, 'c1', 'kim')).toEqual({ attests: true, due: [] })
  })
})

describe('invoiceAwaitsAttestOf', () => {
  it('answers for the one invoice asked about', async () => {
    const supplier_invoices = [
      invoice(1),
      invoice(2, { approved_at: '2026-12-02T10:00:00Z', status: 'approved' }),
      invoice(3, { company_id: 'c2' }),
    ]
    expect(await invoiceAwaitsAttestOf(client({ supplier_invoices }), 'c1', 'kim', uuid(1))).toBe(true)
    expect(await invoiceAwaitsAttestOf(client({ supplier_invoices }), 'c1', 'kim', uuid(2))).toBe(false)
    expect(await invoiceAwaitsAttestOf(client({ supplier_invoices }), 'c1', 'kim', uuid(3))).toBe(false)
    expect(await invoiceAwaitsAttestOf(client({ supplier_invoices }), 'c1', 'alex', uuid(1))).toBe(false)
  })
})

describe('loadSupplierInvoiceAttestsDue', () => {
  it('throws when anything it stands on could not be read, so an outage is never "nothing waits"', async () => {
    for (const table of ['company_attest_policies', 'company_settings', 'company_members', 'supplier_invoices', 'supplier_invoice_attestations']) {
      const mock = createTableMockSupabase({
        company_attest_policies: { data: policy() },
        company_attest_limits: { data: [] },
        company_settings: { data: { accounting_method: 'accrual' } },
        company_members: { data: MEMBERS },
        supplier_invoices: { data: [invoice(1)] },
        supplier_invoice_attestations: { data: [] },
      })
      mock.setTable(table, { error: { code: '57014', message: 'canceling statement due to statement timeout' } })
      await expect(loadSupplierInvoiceAttestsDue(mock.supabase as never, 'c1', 'kim'), table).rejects.toBeTruthy()
    }
  })

  it('reads only the invoices it is asked about, those of them that wait', async () => {
    const supplier_invoices = [invoice(1), invoice(2), invoice(3, { approved_at: '2026-12-02T10:00:00Z', status: 'approved' })]
    const { due } = await loadSupplierInvoiceAttestsDue(client({ supplier_invoices }), 'c1', 'kim', { invoiceIds: [uuid(2), uuid(3)] })
    expect(due.map((d) => d.supplier_invoice_id)).toEqual([uuid(2)])
    expect((await loadSupplierInvoiceAttestsDue(client({ supplier_invoices }), 'c1', 'kim', { invoiceIds: [] })).due).toEqual([])
  })

  it('reads only as many invoices as the caller caps it to', async () => {
    const supplier_invoices = Array.from({ length: 5 }, (_, i) => invoice(i + 1))
    expect((await loadSupplierInvoiceAttestsDue(client({ supplier_invoices }), 'c1', 'kim', { scanCap: 2 })).due).toHaveLength(2)
    expect((await loadSupplierInvoiceAttestsDue(client({ supplier_invoices }), 'c1', 'kim')).due).toHaveLength(5)
  })
})
