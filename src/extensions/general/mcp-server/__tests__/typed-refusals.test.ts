/**
 * Refusals as the agent receives them, through the one dispatch point
 * (toToolError → getStructuredError): a stable code and an explicit
 * retryable, not UNKNOWN_ERROR.
 *
 * Seen 2026-09-23..28: MCP calls from dozens of companies came back as
 * UNKNOWN_ERROR, "Något gick fel. Försök igen.", for failures the agent could
 * only fix by changing its call (an ambiguous voucher ref, a closed period, an
 * unknown group_by, a missing document id). "Try again" was the wrong advice
 * for every one of them. Each case below is a site that threw a plain Error.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'

const mockValidateInvoiceLink = vi.fn()
vi.mock('@/lib/invoices/voucher-matching', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/invoices/voucher-matching')>()),
  validateVoucherForInvoiceLink: (...a: unknown[]) => mockValidateInvoiceLink(...a),
}))

import { tools } from '../server'
import { toToolError } from '../tool-result'
import { DimensionResolutionError } from '../dimensions'
import { getErrorEntry } from '@/lib/errors/structured-errors'

const tool = (name: string) => {
  const found = tools.find((t) => t.name === name)
  if (!found) throw new Error(`missing tool ${name}`)
  return found
}

/** Run a tool that must refuse, and return the envelope the agent receives. */
async function refusal(name: string, args: Record<string, unknown>, supabase: unknown) {
  let thrown: unknown
  try {
    await tool(name).execute(args, 'company-1', 'user-1', supabase as never, { type: 'api_key' })
  } catch (err) {
    thrown = err
  }
  expect(thrown, `${name} should have refused`).toBeDefined()
  return toToolError(thrown, { toolName: name }).error
}

const OP_ID = '0e5f0000-0000-4000-8000-000000000001'
const DOC_ID = '0d0c0000-0000-4000-8000-000000000002'
const JE_ID = '0a0e0000-0000-4000-8000-000000000003'
const NO_ROW = { code: 'PGRST116', message: 'Cannot coerce the result to a single JSON object', details: 'The result contains 0 rows' }
const TIMEOUT = { code: '57014', message: 'canceling statement due to statement timeout' }

beforeEach(() => {
  vi.clearAllMocks()
})

describe('generated operation tools (parseOrThrow)', () => {
  it('a read tool names the missing argument: VALIDATION_ERROR with a Swedish reason', async () => {
    const from = vi.fn()
    const error = await refusal('gnubok_get_behandlingshistorik', {}, { from })

    expect(error).toMatchObject({ code: 'VALIDATION_ERROR', retryable: false, message_sv: 'period_id: Obligatoriskt fält saknas.' })
    expect(error.message_en).toMatch(/^Invalid arguments: period_id: /)
    expect(from).not.toHaveBeenCalled()
  })

  it('a staged write names every field at fault before any database work', async () => {
    const from = vi.fn()
    const error = await refusal('gnubok_create_dimension', { sie_dim_no: 'x' }, { from, rpc: vi.fn() })

    expect(error.code).toBe('VALIDATION_ERROR')
    expect(error.message_sv).toBe('name: Obligatoriskt fält saknas. sie_dim_no: Fel typ: ska vara ett tal.')
    expect(from).not.toHaveBeenCalled()
  })

  it('match_batch_allocate names each field at fault once, and still applies the rules over the whole body', async () => {
    // The path id joins MatchBatchSchema's body; its field checks ran there
    // and again when the body's own refinements were re-run, so every field
    // refusal reached the agent twice.
    const from = vi.fn()
    const rpc = vi.fn()
    const allocations = [{ kind: 'customer_invoice', invoice_id: '0c1a0000-0000-4000-8000-000000000004', amount: 100 }]
    const base = { transaction_id: '0b7c0000-0000-4000-8000-000000000005', allocations }

    const fields = await refusal(
      'gnubok_match_batch_allocate',
      { ...base, fees: [{ account: '1930', amount: 5 }], customer_receivables: [{ account: '1510', amount: 10, description: 'x'.repeat(101) }] },
      { from, rpc },
    )
    expect(fields.code).toBe('VALIDATION_ERROR')
    expect(fields.message_en).toBe(
      'Invalid arguments: fees.0.account: Fee account must be a BAS class 6 cost account, e.g. 6570; customer_receivables.0.description: At most 100 characters',
    )

    const whole = await refusal('gnubok_match_batch_allocate', { ...base, fees: [{ account: '6570', amount: 100 }] }, { from, rpc })
    expect(whole.message_en).toBe('Invalid arguments: fees: The fees must be smaller than the invoices they settle')
    expect(from).not.toHaveBeenCalled()
    expect(rpc).not.toHaveBeenCalled()
  })
})

describe('NOT_FOUND and CONFLICT: pending operations', () => {
  it('reject: an operation that does not exist is NOT_FOUND, naming the id', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: null, error: NO_ROW })
    const error = await refusal('gnubok_reject_pending_operation', { operation_id: OP_ID }, supabase)

    expect(error).toMatchObject({ code: 'NOT_FOUND', retryable: false })
    expect(error.message_en).toContain(OP_ID)
  })

  it('reject: a malformed id is a miss as well', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: null, error: { code: '22P02', message: 'invalid input syntax for type uuid: "op-1"' } })
    expect((await refusal('gnubok_reject_pending_operation', { operation_id: 'op-1' }, supabase)).code).toBe('NOT_FOUND')
  })

  it('reject: a statement timeout stays transient instead of reading as a wrong id', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: null, error: TIMEOUT })
    expect(await refusal('gnubok_reject_pending_operation', { operation_id: OP_ID }, supabase)).toMatchObject({
      code: 'TRANSIENT_ERROR',
      retryable: true,
    })
  })

  it('approve: an operation that does not exist is NOT_FOUND too', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: null, error: NO_ROW })
    expect((await refusal('gnubok_approve_pending_operation', { operation_id: OP_ID }, supabase)).code).toBe('NOT_FOUND')
  })

  it('reject: an operation already rejected is CONFLICT (REST answers 409), not retryable', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: [{ id: OP_ID, status: 'rejected', operation_type: 'create_voucher', risk_level: 'medium' }] })
    expect(await refusal('gnubok_reject_pending_operation', { operation_id: OP_ID }, supabase)).toMatchObject({
      code: 'CONFLICT',
      retryable: false,
      message_en: 'Operation already rejected.',
    })
  })

  it('reject: losing the claim to a parallel approval is CONFLICT as well', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: [{ id: OP_ID, status: 'pending', operation_type: 'create_voucher', risk_level: 'medium' }] })
    enqueue({ data: [] }) // CAS update: 0 rows
    expect((await refusal('gnubok_reject_pending_operation', { operation_id: OP_ID }, supabase)).code).toBe('CONFLICT')
  })
})

describe('NOT_FOUND: documents and verifikat', () => {
  it('get_document_content: an unknown id is NOT_FOUND naming it', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: null })
    const error = await refusal('gnubok_get_document_content', { document_id: DOC_ID }, supabase)

    expect(error).toMatchObject({ code: 'NOT_FOUND', retryable: false })
    expect(error.message_en).toContain(DOC_ID)
  })

  it('get_document_content: a file name sent as the id (22P02) is NOT_FOUND, not a database error', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: null, error: { code: '22P02', message: 'invalid input syntax for type uuid: "scan-2026.pdf"' } })
    const error = await refusal('gnubok_get_document_content', { document_id: 'scan-2026.pdf' }, supabase)

    expect(error.code).toBe('NOT_FOUND')
    expect(error.message_en).toContain('scan-2026.pdf')
  })

  it('link_document_to_voucher: a missing verifikat is NOT_FOUND', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: DOC_ID, file_name: 'kvitto.pdf', mime_type: 'application/pdf', journal_entry_id: null } })
    enqueue({ data: null })
    const error = await refusal('gnubok_link_document_to_voucher', { document_id: DOC_ID, journal_entry_id: JE_ID }, supabase)

    expect(error.code).toBe('NOT_FOUND')
    expect(error.message_en).toMatch(/^Journal entry not found/)
  })

  it('link_document_to_voucher: a database error on the document lookup stays one', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: null, error: TIMEOUT })
    enqueue({ data: null })
    expect(await refusal('gnubok_link_document_to_voucher', { document_id: DOC_ID, journal_entry_id: JE_ID }, supabase)).toMatchObject({
      code: 'TRANSIENT_ERROR',
      retryable: true,
    })
  })

  it('reverse_journal_entry: a voucher ref with no entry is NOT_FOUND', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: [] })
    const error = await refusal('gnubok_reverse_journal_entry', { entry_id: 'A-999' }, supabase)

    expect(error).toMatchObject({ code: 'NOT_FOUND', retryable: false })
    expect(error.message_en).toContain('"A-999"')
  })
})

describe('VALIDATION_ERROR: arguments the agent must change', () => {
  it('correct_entry / reverse: a voucher ref in several fiscal years keeps the candidates to pick from', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({
      data: [
        { id: '11111111-1111-4111-8111-111111111111', entry_date: '2026-08-10', description: 'Google Workspace' },
        { id: '22222222-2222-4222-8222-222222222222', entry_date: '2025-08-11', description: 'Leverantörsfaktura' },
      ],
    })
    const error = await refusal('gnubok_reverse_journal_entry', { entry_id: 'A-149' }, supabase)

    expect(error).toMatchObject({ code: 'VALIDATION_ERROR', retryable: false })
    expect(error.message_en).toMatch(/^Invalid arguments: entry_id: Voucher "A-149" matches multiple entries/)
    expect(error.message_en).toContain('id=11111111-1111-4111-8111-111111111111')
    expect(error.message_en).toContain('id=22222222-2222-4222-8222-222222222222')
    expect(error.message_sv).toBe('entry_id: Verifikation A-149 finns i flera räkenskapsår: ange verifikationens id (UUID) i stället.')
  })

  it('an entry reference that is neither a UUID nor a voucher ref', async () => {
    const from = vi.fn()
    const error = await refusal('gnubok_reverse_journal_entry', { entry_id: 'last one' }, { from })
    expect(error.code).toBe('VALIDATION_ERROR')
    expect(from).not.toHaveBeenCalled()
  })

  it('query_journal: an unknown group_by lists the valid ones', async () => {
    const from = vi.fn()
    const error = await refusal('gnubok_query_journal', { group_by: 'month' }, { from })

    expect(error.code).toBe('VALIDATION_ERROR')
    expect(error.message_en).toBe(
      'Invalid arguments: group_by: must be one of: account_number, voucher_series, source_type, cost_center, project',
    )
    expect(error.message_sv).toBe('group_by: Måste vara ett av: account_number, voucher_series, source_type, cost_center, project.')
  })

  it('get_invoice_deliveries: a missing invoice_id', async () => {
    const from = vi.fn()
    const error = await refusal('gnubok_get_invoice_deliveries', {}, { from })
    expect(error).toMatchObject({ code: 'VALIDATION_ERROR', message_en: 'Invalid arguments: invoice_id: is required' })
    expect(from).not.toHaveBeenCalled()
  })

  it('categorize_transaction: an unknown category', async () => {
    const { supabase } = createQueuedMockSupabase()
    const error = await refusal('gnubok_categorize_transaction', { transaction_id: JE_ID, category: 'other' }, supabase)
    expect(error.code).toBe('VALIDATION_ERROR')
    expect(error.message_sv).toMatch(/^category: Okänd kategori "other"\. Giltiga kategorier: /)
  })

  it('update_customer: nothing to change', async () => {
    const { supabase } = createQueuedMockSupabase()
    const error = await refusal('gnubok_update_customer', { customer_id: '11111111-1111-4111-8111-111111111111' }, supabase)
    expect(error).toMatchObject({
      code: 'VALIDATION_ERROR',
      message_en: 'Invalid customer update: changes: At least one customer field must be supplied',
    })
  })

  it('set_inbox_extracted_data: every field at fault, named from extracted_data', async () => {
    const { supabase } = createQueuedMockSupabase()
    const error = await refusal('gnubok_set_inbox_extracted_data', { inbox_item_id: 'inbox-1', extracted_data: { supplier: 'not-an-object' } }, supabase)
    expect(error.code).toBe('VALIDATION_ERROR')
    expect(error.message_en).toMatch(/^Invalid extracted_data: extracted_data\./)
    expect(error.message_en).not.toMatch(/"code":/) // no raw Zod JSON
  })

  it('set_inbox_extracted_data: no extracted_data at all', async () => {
    const { supabase } = createQueuedMockSupabase()
    const error = await refusal('gnubok_set_inbox_extracted_data', { inbox_item_id: 'inbox-1' }, supabase)
    expect(error).toMatchObject({ code: 'VALIDATION_ERROR', message_sv: 'extracted_data: Obligatoriskt fält saknas.' })
  })

  it('create_skill: a step over 200 characters', async () => {
    const { supabase } = createQueuedMockSupabase()
    const error = await refusal('gnubok_create_skill', { name: 'Månadsflöde', description: 'Stäng månaden', steps: ['x'.repeat(201)] }, supabase)
    expect(error).toMatchObject({ code: 'VALIDATION_ERROR', retryable: false, message_sv: 'steps.0: Högst 200 tecken.' })
    expect(error.message_en).toMatch(/^Invalid skill: steps\.0: /)
  })

  it('create_skill: markup in the text of knowledge is the caller\'s text to fix', async () => {
    const { supabase } = createQueuedMockSupabase()
    const error = await refusal(
      'gnubok_create_skill',
      { kind: 'rules', name: 'Momsregler', description: 'Så bokför vi moms', text: 'Bokför alltid <b>moms</b> separat.' },
      supabase,
    )
    expect(error.code).toBe('VALIDATION_ERROR')
    expect(error.message_en).toMatch(/^Invalid skill: text: Line \d+: use plain Markdown/)
    expect(supabase.from).not.toHaveBeenCalled()
  })
})

describe('the server\'s own parse is not the caller\'s fault', () => {
  it('create_skill: a flow body the builder assembled that fails SkillBodySchema is INTERNAL_ERROR', async () => {
    // buildOwnSkill cleans every field, yet a description that opens with a
    // bare "export " still becomes a line markdownProblems rejects: the
    // builder's promise is what failed, not the agent's arguments.
    const { supabase } = createQueuedMockSupabase()
    const error = await refusal(
      'gnubok_create_skill',
      { name: 'Månadsflöde', description: 'export the invoices to the accountant', steps: ['Hämta fakturorna'] },
      supabase,
    )
    expect(error.code).toBe('INTERNAL_ERROR')
    expect(error.code).not.toBe('VALIDATION_ERROR')
    expect(error.message_en).toMatch(/failed its own validation \(a server bug\)/)
    expect(supabase.from).not.toHaveBeenCalled()
  })
})

describe('registry codes the refusal already had', () => {
  // gnubok_unlock_period is generated from fiscal-periods.unlock, whose input takes a uuid.
  const FP = 'a8f1c2d3-4e5f-4a6b-8c7d-9e0f1a2b3c4d'

  it('unlock_period: a closed period is PERIOD_UNLOCK_CLOSED', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: FP, name: '2025', period_start: '2025-01-01', period_end: '2025-12-31', is_closed: true, locked_at: '2026-02-01T00:00:00Z' } })
    expect(await refusal('gnubok_unlock_period', { fiscal_period_id: FP }, supabase)).toMatchObject({
      code: 'PERIOD_UNLOCK_CLOSED',
      retryable: false,
      message_sv: getErrorEntry('PERIOD_UNLOCK_CLOSED')!.message_sv,
    })
  })

  it('unlock_period: a period that is not locked is PERIOD_UNLOCK_NOT_LOCKED', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: FP, name: '2026', period_start: '2026-01-01', period_end: '2026-12-31', is_closed: false, locked_at: null } })
    expect((await refusal('gnubok_unlock_period', { fiscal_period_id: FP }, supabase)).code).toBe('PERIOD_UNLOCK_NOT_LOCKED')
  })

  it('bulk_book_transactions: unbalanced manual_lines are BULK_BOOK_UNBALANCED with both totals, before any query', async () => {
    const from = vi.fn()
    const error = await refusal(
      'gnubok_bulk_book_transactions',
      {
        tx_ids: ['11111111-1111-4111-8111-111111111111'],
        entry_description: 'Skatteverket',
        manual_lines: [
          { account_number: '2710', debit_amount: 3001.41, credit_amount: 0, currency: 'SEK' },
          { account_number: '2731', debit_amount: 0, credit_amount: 590.28, currency: 'SEK' },
        ],
      },
      { from },
    )
    expect(error).toMatchObject({ code: 'BULK_BOOK_UNBALANCED' })
    // Intl separates thousands and the currency with no-break spaces.
    expect(error.message_sv).toMatch(/^Verifikationen balanserar inte \(3\s001,41\skr debet vs 590,28\skr kredit\)\.$/)
    expect(from).not.toHaveBeenCalled()
  })

  it('link_invoice_to_voucher: the validator code rides on .code, its details stay in the text', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'inv-1', invoice_number: '1042', status: 'sent', document_type: 'invoice', currency: 'SEK', remaining_amount: 312 } })
    mockValidateInvoiceLink.mockResolvedValue({
      ok: false,
      code: 'LINK_VOUCHER_AMOUNT_EXCEEDS_REMAINING',
      details: { ar_credit: 313, remaining: 312 },
    })
    const error = await refusal('gnubok_link_invoice_to_voucher', { invoice_id: 'inv-1', journal_entry_id: JE_ID }, supabase)

    expect(error).toMatchObject({
      code: 'LINK_VOUCHER_AMOUNT_EXCEEDS_REMAINING',
      retryable: false,
      message_sv: getErrorEntry('LINK_VOUCHER_AMOUNT_EXCEEDS_REMAINING')!.message_sv,
    })
    expect(error.message_en).toContain('Details: {"ar_credit":313,"remaining":312}')
  })
})

// Refusals production answered as UNKNOWN_ERROR (mcp.tool_called, 30 days to
// 2026-12-02): plain Errors whose sentence was right but whose code told the
// agent nothing, so one agent sent the same link eleven times. Each now
// carries the registry code its sibling door already used.
describe('state refusals carry their registry code, not UNKNOWN_ERROR', () => {
  const SI_ID = '5f1a0000-0000-4000-8000-000000000004'

  it('link_invoice_to_voucher: a paid invoice is MATCH_INVOICE_NOT_OPEN', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'inv-1', invoice_number: '1042', status: 'paid', document_type: 'invoice', currency: 'SEK', remaining_amount: 0 } })
    const error = await refusal('gnubok_link_invoice_to_voucher', { invoice_id: 'inv-1', journal_entry_id: JE_ID }, supabase)

    expect(error).toMatchObject({ code: 'MATCH_INVOICE_NOT_OPEN', retryable: false })
    expect(error.message_en).toContain('must be sent, overdue, or partially_paid')
    expect(mockValidateInvoiceLink).not.toHaveBeenCalled()
  })

  it('link_supplier_invoice_to_voucher: a missing supplier invoice is NOT_FOUND', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: null, error: NO_ROW })
    expect(await refusal('gnubok_link_supplier_invoice_to_voucher', { supplier_invoice_id: SI_ID, journal_entry_id: JE_ID }, supabase))
      .toMatchObject({ code: 'NOT_FOUND', retryable: false, message_en: 'Supplier invoice not found' })
  })

  it('find_voucher_candidates_for_supplier_invoice: an unknown id is NOT_FOUND, as the customer-invoice twin answers', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: null, error: NO_ROW })
    expect(await refusal('gnubok_find_voucher_candidates_for_supplier_invoice', { supplier_invoice_id: SI_ID }, supabase))
      .toMatchObject({ code: 'NOT_FOUND', retryable: false })
  })

  it('find_voucher_candidates_for_supplier_invoice: a statement timeout stays transient, not a wrong id', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: null, error: TIMEOUT })
    const error = await refusal('gnubok_find_voucher_candidates_for_supplier_invoice', { supplier_invoice_id: SI_ID }, supabase)
    expect(error.code).not.toBe('NOT_FOUND')
    expect(error.retryable).toBe(true)
  })

  it('create_invoice: an unknown customer is CUSTOMER_NOT_FOUND', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: null, error: NO_ROW })
    const error = await refusal('gnubok_create_invoice', {
      customer_id: '0c0c0000-0000-4000-8000-000000000005',
      items: [{ description: 'Konsult', quantity: 1, unit: 'tim', unit_price: 1000 }],
    }, supabase)
    expect(error).toMatchObject({ code: 'CUSTOMER_NOT_FOUND', retryable: false })
  })

  it('approve_pending_operation: a high-risk operation without confirmed names the argument', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: OP_ID, company_id: 'company-1', status: 'pending', operation_type: 'create_voucher', risk_level: 'high', params: {} } })
    const error = await refusal('gnubok_approve_pending_operation', { operation_id: OP_ID }, supabase)

    expect(error).toMatchObject({ code: 'VALIDATION_ERROR', retryable: false })
    expect(error.message_en).toContain('pass confirmed=true')
    expect(error.message_sv).toContain('confirmed')
  })
})

describe('the refusals still seen as UNKNOWN_ERROR carry a code', () => {
  it('generate_rot_rut_file: an unknown deduction_type names the argument', async () => {
    const from = vi.fn()
    const error = await refusal('gnubok_generate_rot_rut_file', { deduction_type: 'roth' }, { from })

    expect(error).toMatchObject({ code: 'VALIDATION_ERROR', retryable: false, message_sv: 'deduction_type: Ogiltigt värde.' })
    expect(error.message_en).toBe('deduction_type must be rot, rut or gron_teknik')
    expect(from).not.toHaveBeenCalled()
  })

  it('a dimension value the register cannot resolve is VALIDATION_ERROR with its Swedish reason', async () => {
    const message = 'Okänt kostnadsställe: "KVADRAT" (dimension 1). Skapa värdet i registret först.'
    const error = toToolError(new DimensionResolutionError(message, 1, 'KVADRAT')).error

    expect(error).toMatchObject({ code: 'VALIDATION_ERROR', retryable: false, message_en: message })
    expect(error.message_sv).toBe(`dimensions: ${message}`)
  })

  it('bulk_book_inbox_items: nothing bookable is INBOX_BOOK_NOTHING_BOOKABLE with the counts in Swedish', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: [{ id: 'inbox-1', matched_transaction_id: null, created_journal_entry_id: null, created_supplier_invoice_id: null }] })
    const error = await refusal('gnubok_bulk_book_inbox_items', { item_ids: ['inbox-1', 'inbox-2'], category: 'expense_other' }, supabase)

    expect(error).toMatchObject({ code: 'INBOX_BOOK_NOTHING_BOOKABLE', retryable: false })
    expect(error.message_sv).toContain('Inga av de 2 valda underlagen kan bokföras: 1 saknar matchad banktransaktion, 0 är redan bokförda, 1 hittades inte.')
    expect(error.remediation?.tool).toBe('gnubok_match_transaction_to_invoice')
  })

  it('the new codes are registered, permanent, and keep the Swedish text the site composes', () => {
    for (const code of ['INBOX_BOOK_NOTHING_BOOKABLE', 'SKATTEKONTO_ROW_NO_RULE', 'SKATTEKONTO_ROWS_NOTHING_BOOKABLE']) {
      expect(getErrorEntry(code), code).toMatchObject({ retryable: false, thrown_message_sv: true })
    }
    // A row booked by hand stays open until it is linked: both hints say so.
    for (const code of ['SKATTEKONTO_ROW_NO_RULE', 'SKATTEKONTO_ROWS_NOTHING_BOOKABLE']) {
      expect(getErrorEntry(code)?.remediation?.description, code).toMatch(/gnubok_create_voucher.*gnubok_reconcile_match/)
    }
  })
})
