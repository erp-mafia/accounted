/**
 * The agent path for a supplier's credit note in the inbox (issue #2980):
 * gnubok_create_supplier_invoice_from_inbox stages nothing for a credit note
 * and hands over to gnubok_credit_supplier_invoice with the inbox item, which
 * refuses at staging what the commit would refuse (a partial credit note, an
 * invoice whose rows do not add up to it). The credit note it registers on
 * its own is tested in supplier-credit-on-its-own.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { CreditTargetResolution, CreditTargetCandidate } from '@/lib/supplier-invoices/credit-target'

const resolveTargetMock = vi.fn()
vi.mock('@/lib/supplier-invoices/credit-target', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/supplier-invoices/credit-target')>()
  return { ...actual, resolveInboxCreditTarget: (...args: unknown[]) => resolveTargetMock(...args) }
})

// The client below answers every read with one row, never a list.
vi.mock('@/lib/supplier-invoices/registered-credits', () => ({
  findRegisteredCredits: async () => ({ sameNumber: [], sameAmount: [] }),
}))

const creditMock = vi.fn()
vi.mock('@/lib/supplier-invoices/credit', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/supplier-invoices/credit')>()
  return { ...actual, creditSupplierInvoice: (...args: unknown[]) => creditMock(...args) }
})

import { tools } from '../server'
import { toToolError } from '../tool-result'
import { creditNoteHandoff } from '../inbox-credit-note'

const INBOX_ITEM_ID = '77777777-7777-4777-8777-777777777777'
const INVOICE_ID = '88888888-8888-4888-8888-888888888888'

const candidate: CreditTargetCandidate = {
  supplier_invoice_id: INVOICE_ID,
  supplier_invoice_number: '10234',
  arrival_number: 12,
  supplier_id: 'sup-1',
  supplier_name: 'Programvara AB',
  invoice_date: '2026-09-01',
  status: 'approved',
  currency: 'SEK',
  total: 10000,
}

const resolution = (overrides: Partial<CreditTargetResolution>): CreditTargetResolution => ({
  status: 'matched',
  matched_on: 'invoice_number',
  invoice: candidate,
  candidates: [candidate],
  credit_total: 10000,
  ...overrides,
})

/** A client that answers every read with `row` and records inserts. */
function client(row: Record<string, unknown> | null, inserts: Array<{ table: string; payload: unknown }> = []) {
  const chain = (table: string): unknown =>
    new Proxy(
      {},
      {
        get(_t, prop) {
          if (prop === 'then') return (resolve: (v: unknown) => void) => resolve({ data: row, error: null })
          if (prop === 'single' || prop === 'maybeSingle') {
            if (table === 'pending_operations') return () => Promise.resolve({ data: { id: 'op-1' }, error: null })
            // The credit refuses a settings row it cannot read (accounted#58).
            if (table === 'company_settings') return () => Promise.resolve({ data: { accounting_method: 'accrual' }, error: null })
            return () => Promise.resolve({ data: row, error: null })
          }
          return (...args: unknown[]) => {
            if (prop === 'insert') inserts.push({ table, payload: args[0] })
            return chain(table)
          }
        },
      },
    )
  return { from: vi.fn((table: string) => chain(table)), rpc: vi.fn().mockResolvedValue({ data: null, error: null }) } as never
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('creditNoteHandoff', () => {
  const none = resolution({ status: 'none', invoice: null, matched_on: null, candidates: [] })
  const ambiguous = resolution({ status: 'ambiguous', invoice: null, matched_on: null, candidates: [candidate, { ...candidate, supplier_invoice_id: 'x' }] })
  /** The credit note registered on its own: the inbox item, and no invoice. */
  const ON_ITS_OWN = { tool: 'gnubok_credit_supplier_invoice', args: { inbox_item_id: INBOX_ITEM_ID } }

  it('points a matched credit note at gnubok_credit_supplier_invoice with the inbox item', () => {
    for (const registersOwn of [true, false]) {
      const handoff = creditNoteHandoff(INBOX_ITEM_ID, { target: resolution({}), registersOwn })
      expect(handoff.next).toMatchObject({
        tool: 'gnubok_credit_supplier_invoice',
        args: { supplier_invoice_id: INVOICE_ID, inbox_item_id: INBOX_ITEM_ID },
      })
      expect(handoff.preview).toMatchObject({ document_kind: 'credit_note' })
    }
  })

  it('never hands a partial credit note to the full credit: it is registered on its own and set off', () => {
    const handoff = creditNoteHandoff(INBOX_ITEM_ID, { target: resolution({ status: 'partial', credit_total: 2500 }), registersOwn: true })
    expect(handoff.message).toMatch(/only part/)
    expect(handoff.message).toContain('gnubok_set_off_supplier_credit')
    expect(handoff.next).toMatchObject(ON_ITS_OWN)
    expect(handoff.next!.args).not.toHaveProperty('supplier_invoice_id')
  })

  it('a credit note for no registered invoice is registered on its own too', () => {
    expect(creditNoteHandoff(INBOX_ITEM_ID, { target: none, registersOwn: true }).next).toMatchObject(ON_ITS_OWN)
    const open = creditNoteHandoff(INBOX_ITEM_ID, { target: resolution({ status: 'none', invoice: null, matched_on: null }), registersOwn: true })
    expect(open.next).toMatchObject(ON_ITS_OWN)
    // Unless it credits one of the supplier's invoices whole, which the document or the user says.
    expect(open.message).toMatch(/credits one of preview\.credit_target\.candidates whole/)
  })

  it('kontantmetoden or another currency: its own verifikat, as before, and no tool that would refuse it', () => {
    for (const target of [resolution({ status: 'partial', credit_total: 2500 }), none]) {
      const handoff = creditNoteHandoff(INBOX_ITEM_ID, { target, registersOwn: false })
      expect(handoff.next).toBeUndefined()
      expect(handoff.message).toContain('gnubok_create_voucher')
      expect(handoff.message).not.toContain('gnubok_set_off_supplier_credit')
    }
  })

  it('asks for a choice when several invoices fit, without arguments that would register it on its own', () => {
    for (const registersOwn of [true, false]) {
      const handoff = creditNoteHandoff(INBOX_ITEM_ID, { target: ambiguous, registersOwn })
      expect(handoff.next?.tool).toBe('gnubok_credit_supplier_invoice')
      expect(handoff.next?.args).toBeUndefined()
      expect(handoff.message).toMatch(/Ask the user/)
    }
  })

  it('an invoice that only shares its amount is a question, with the way on when the answer is no', () => {
    const target = resolution({ matched_on: 'supplier_amount' })
    const handoff = creditNoteHandoff(INBOX_ITEM_ID, { target, registersOwn: true })
    expect(handoff.message).toMatch(/ask the user whether it credits that one/)
    expect(handoff.message).toContain('registers it on its own')
    expect(handoff.next).toMatchObject({ args: { supplier_invoice_id: INVOICE_ID, inbox_item_id: INBOX_ITEM_ID } })
    expect(creditNoteHandoff(INBOX_ITEM_ID, { target, registersOwn: false }).message).toContain('gnubok_create_voucher')
  })

  it('asks about a registered credit of the same amount before another one is registered', () => {
    const sameAmount = [{ id: 'credit-1', supplier_invoice_number: 'KREDIT-10234', invoice_date: '2026-09-10', is_credit_note: true, created_at: '2026-09-20T08:00:00+00:00' }]
    const handoff = creditNoteHandoff(INBOX_ITEM_ID, { target: none, registersOwn: true, sameAmount })
    expect(handoff.message).toMatch(/KREDIT-10234, 2026-09-10\): ask the user whether this is the same one/)
  })

  it('says an already credited invoice is done, and sends a misread amount back to the reading', () => {
    expect(creditNoteHandoff(INBOX_ITEM_ID, { target: resolution({ status: 'already_credited' }), registersOwn: false }).next).toBeUndefined()
    expect(creditNoteHandoff(INBOX_ITEM_ID, { target: resolution({ status: 'amount_differs' }), registersOwn: true }).next?.tool).toBe('gnubok_set_inbox_extracted_data')
  })
})

describe('gnubok_create_supplier_invoice_from_inbox with a credit note', () => {
  const tool = tools.find((t) => t.name === 'gnubok_create_supplier_invoice_from_inbox')!

  it('stages nothing and hands over to crediting the invoice it references', async () => {
    resolveTargetMock.mockResolvedValue(resolution({}))
    const inserts: Array<{ table: string; payload: unknown }> = []
    const inbox = {
      id: INBOX_ITEM_ID,
      status: 'received',
      kind_hint: null,
      matched_supplier_id: 'sup-1',
      created_supplier_invoice_id: null,
      document_id: 'doc-1',
      extracted_data: {
        documentKind: 'credit_note',
        supplier: { name: 'Programvara AB' },
        invoice: { invoiceNumber: 'K-778', invoiceDate: '2026-09-18', currency: 'SEK', creditedInvoiceNumber: '10234' },
        totals: { subtotal: -8000, vatAmount: -2000, total: -10000 },
        lineItems: [],
      },
    }

    const result = (await tool.execute({ inbox_item_id: INBOX_ITEM_ID }, 'company-1', 'user-1', client(inbox, inserts))) as {
      staged: boolean
      next?: { tool?: string; args?: Record<string, unknown> }
      preview: Record<string, unknown>
    }

    expect(result.staged).toBe(false)
    expect(result.next).toMatchObject({
      tool: 'gnubok_credit_supplier_invoice',
      args: { supplier_invoice_id: INVOICE_ID, inbox_item_id: INBOX_ITEM_ID },
    })
    expect(resolveTargetMock).toHaveBeenCalledWith(expect.anything(), 'company-1', expect.objectContaining({ id: INBOX_ITEM_ID }), { supplierId: 'sup-1' })
    expect(inserts.filter((i) => i.table === 'pending_operations')).toEqual([])
  })

  it('treats a supplier invoice read with negative amounts as a credit note', async () => {
    resolveTargetMock.mockResolvedValue(resolution({ status: 'partial', credit_total: 2500 }))
    const inbox = {
      id: INBOX_ITEM_ID,
      status: 'received',
      kind_hint: 'supplier_invoice',
      matched_supplier_id: 'sup-1',
      created_supplier_invoice_id: null,
      document_id: 'doc-1',
      extracted_data: {
        documentKind: 'supplier_invoice',
        invoice: { invoiceNumber: 'K-1', invoiceDate: '2026-09-18', currency: 'SEK' },
        totals: { subtotal: -2000, vatAmount: -500, total: 2500 },
        lineItems: [],
      },
    }
    const result = (await tool.execute({ inbox_item_id: INBOX_ITEM_ID }, 'company-1', 'user-1', client(inbox))) as {
      staged: boolean
      next?: unknown
    }
    expect(result.staged).toBe(false)
    expect(result.next).toMatchObject({ tool: 'gnubok_credit_supplier_invoice', args: { inbox_item_id: INBOX_ITEM_ID } })
  })
})

describe('gnubok_credit_supplier_invoice', () => {
  const tool = tools.find((t) => t.name === 'gnubok_credit_supplier_invoice')!

  it('declares inbox_item_id beside supplier_invoice_id, and asks for one of them', async () => {
    const schema = tool.inputSchema as { properties: Record<string, unknown>; required?: string[] }
    expect(Object.keys(schema.properties)).toEqual(expect.arrayContaining(['supplier_invoice_id', 'inbox_item_id']))
    expect(schema.required).toBeUndefined()
    await expect(tool.execute({}, 'company-1', 'user-1', client(null))).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
    expect(creditMock).not.toHaveBeenCalled()
  })

  it('declares credit_date, the service\'s own date field (crm#1733)', () => {
    const schema = tool.inputSchema as { properties: Record<string, unknown> }
    expect(schema.properties).toHaveProperty('credit_date')
  })

  it('passes credit_date to the dry run and stages it for the approval (crm#1733)', async () => {
    creditMock.mockResolvedValue({
      ok: true,
      dryRun: true,
      preview: {
        credit_note: { supplier_invoice_number: 'KREDIT-10234', total: 10000, currency: 'SEK' },
        original_supplier_invoice_number: '10234',
        supplier_name: 'Programvara AB',
        credit_date: '2026-09-12',
        date_source: 'input',
        would_create_reversal_journal_entry: true,
      },
    })
    const inserts: Array<{ table: string; payload: unknown }> = []

    const result = (await tool.execute(
      { supplier_invoice_id: INVOICE_ID, credit_date: '2026-09-12' },
      'company-1',
      'user-1',
      client({ id: 'fp-1', is_closed: false, locked_at: null }, inserts),
    )) as { staged: boolean }

    expect(creditMock).toHaveBeenCalledWith(expect.anything(), INVOICE_ID, { credit_date: '2026-09-12' }, { dryRun: true })
    const staged = inserts.find((i) => i.table === 'pending_operations')?.payload as {
      params: Record<string, unknown>
      preview_data: Record<string, unknown>
    }
    expect(staged.params).toEqual({ supplier_invoice_id: INVOICE_ID, credit_date: '2026-09-12' })
    expect(staged.preview_data).toMatchObject({ credit_date: '2026-09-12', credit_date_source: 'input' })
    expect(result.staged).toBe(true)
  })

  it('refuses a credit_date that is not yyyy-MM-dd before the service is asked', async () => {
    let thrown: unknown
    try {
      await tool.execute({ supplier_invoice_id: INVOICE_ID, credit_date: '12/09/2026' }, 'company-1', 'user-1', client(null))
    } catch (err) {
      thrown = err
    }
    expect(thrown).toBeDefined()
    expect(JSON.stringify(toToolError(thrown))).toContain('credit_date')
    expect(creditMock).not.toHaveBeenCalled()
  })

  it('stages the credit with the inbox item and the credit note\'s own date', async () => {
    creditMock.mockResolvedValue({
      ok: true,
      dryRun: true,
      preview: {
        credit_note: { supplier_invoice_number: 'K-778', total: 10000, currency: 'SEK' },
        original_supplier_invoice_number: '10234',
        supplier_name: 'Programvara AB',
        credit_date: '2026-09-18',
        date_source: 'document',
        would_create_reversal_journal_entry: true,
      },
    })
    const inserts: Array<{ table: string; payload: unknown }> = []

    const result = (await tool.execute(
      { supplier_invoice_id: INVOICE_ID, inbox_item_id: INBOX_ITEM_ID },
      'company-1',
      'user-1',
      client({ id: 'fp-1', is_closed: false, locked_at: null }, inserts),
    )) as { staged: boolean }

    expect(creditMock).toHaveBeenCalledWith(expect.anything(), INVOICE_ID, { inbox_item_id: INBOX_ITEM_ID }, { dryRun: true })
    const staged = inserts.find((i) => i.table === 'pending_operations')?.payload as {
      params: Record<string, unknown>
      preview_data: Record<string, unknown>
    }
    expect(staged.params).toEqual({ supplier_invoice_id: INVOICE_ID, inbox_item_id: INBOX_ITEM_ID })
    expect(staged.preview_data).toMatchObject({ credit_note_number: 'K-778', credit_date: '2026-09-18', credit_date_source: 'document' })
    expect(result.staged).toBe(true)
  })

  it('refuses a partial credit note at staging with SI_CREDIT_PARTIAL', async () => {
    creditMock.mockResolvedValue({ ok: false, code: 'SI_CREDIT_PARTIAL', details: { credit_total: 2500, invoice_total: 10000 } })
    let thrown: unknown
    try {
      await tool.execute({ supplier_invoice_id: INVOICE_ID, inbox_item_id: INBOX_ITEM_ID }, 'company-1', 'user-1', client(null))
    } catch (err) {
      thrown = err
    }
    expect(thrown).toBeDefined()
    const envelope = toToolError(thrown) as { structuredContent?: { error?: { code?: string } } }
    expect(JSON.stringify(envelope)).toContain('SI_CREDIT_PARTIAL')
  })

  it('refuses at staging an invoice whose rows do not add up to it, so no credit is promised and then refused at approval', async () => {
    // The real service, as the approval runs it: the dry run the tool stages
    // from holds the rows to the invoice's payable. A header without rows (a
    // migrated invoice) gives the reversal nothing to take off 2440.
    const { creditSupplierInvoice: realCredit } =
      await vi.importActual<typeof import('@/lib/supplier-invoices/credit')>('@/lib/supplier-invoices/credit')
    creditMock.mockImplementationOnce(realCredit)
    const original = {
      id: INVOICE_ID,
      supplier_id: 'sup-1',
      supplier_invoice_number: '10234',
      arrival_number: 12,
      invoice_date: '2026-09-01',
      status: 'approved',
      currency: 'SEK',
      exchange_rate: null,
      subtotal: 8000,
      vat_amount: 2000,
      total: 10000,
      total_sek: 10000,
      vat_treatment: 'standard_25',
      reverse_charge: false,
      is_credit_note: false,
      supplier: { id: 'sup-1', name: 'Programvara AB', supplier_type: 'swedish_business' },
      items: [],
    }
    const inserts: Array<{ table: string; payload: unknown }> = []
    const db = client(original, inserts)

    let thrown: unknown
    try {
      await tool.execute({ supplier_invoice_id: INVOICE_ID }, 'company-1', 'user-1', db)
    } catch (err) {
      thrown = err
    }

    expect(creditMock).toHaveBeenCalledWith(expect.anything(), INVOICE_ID, {}, { dryRun: true })
    expect(thrown).toMatchObject({
      code: 'SI_CREDIT_ROWS_MISMATCH',
      details: { rows_payable_sek: 0, invoice_payable_sek: 10000 },
    })
    const envelope = JSON.stringify(toToolError(thrown))
    expect(envelope).toContain('SI_CREDIT_ROWS_MISMATCH')
    expect(envelope).toContain('gnubok_link_supplier_invoice_to_voucher')
    // Nothing staged, nothing written, no ankomstnummer drawn.
    expect(inserts).toEqual([])
    expect((db as { rpc: ReturnType<typeof vi.fn> }).rpc).not.toHaveBeenCalled()
  })
})
