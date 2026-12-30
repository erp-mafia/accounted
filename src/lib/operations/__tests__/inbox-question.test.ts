/**
 * One question per arriving document (lib/operations/inbox-question.ts): the
 * small model's "the company's own, and new" is final, anything else is asked
 * of the larger model; only a sure answer acts, and the code holds the
 * guarantees: open items only, mailbox-only moves, private only from a
 * personal mailbox, a copy only of the same total and never the other half of
 * a purchase, the arriving item the one that leaves, restorably. What the
 * company has said and decided is shown to the model, and "dealt with
 * already" acts only on a registered invoice that proves it.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createTableMockSupabase } from '@/tests/helpers'

const generateStructured = vi.fn()
vi.mock('@/lib/ai', () => ({ getAiService: () => ({ generateStructured }) }))
vi.mock('@/lib/documents/inbox-item-actions', () => ({ deleteInboxItem: vi.fn(), resolveInboxBookedState: vi.fn() }))
vi.mock('@/lib/inkorg/pairs-read', () => ({ readArrivalIds: vi.fn() }))
vi.mock('@/lib/documents/bank-match/known-cards', () => ({ readCardOf: vi.fn(() => null), readKnownCards: vi.fn() }))
vi.mock('@/lib/bookkeeping/actor-context-node', () => ({
  runWithActor: vi.fn((_actor: unknown, fn: () => Promise<unknown>) => fn()),
}))
vi.mock('../inbox-no-document', () => ({ takeOutNoDocument: vi.fn() }))
vi.mock('../inbox-private', () => ({ bookedSuppliers: vi.fn(), supplierBooked: vi.fn() }))
vi.mock('../inbox-whose', async () => ({
  // The owner's-name rule is the whose check's own; only the reads are stubbed.
  ...(await vi.importActual<typeof import('../inbox-whose')>('../inbox-whose')),
  companyRow: vi.fn(),
  mailboxOwner: vi.fn(),
  otherCompaniesOf: vi.fn(),
  ownerName: vi.fn(),
}))

import { deleteInboxItem, resolveInboxBookedState } from '@/lib/documents/inbox-item-actions'
import { readArrivalIds } from '@/lib/inkorg/pairs-read'
import { runWithActor } from '@/lib/bookkeeping/actor-context-node'
import { takeOutNoDocument } from '../inbox-no-document'
import { bookedSuppliers, supplierBooked } from '../inbox-private'
import { companyRow, mailboxOwner, otherCompaniesOf, ownerName } from '../inbox-whose'
import {
  actionFor,
  answerInboxDocument,
  askInboxQuestion,
  INBOX_QUESTION_ACTOR_LABEL,
  type InboxAnswer,
  type QuestionItem,
} from '../inbox-question'

const COMPANY = 'c0000000-0000-4000-8000-000000000001'
const OTHER = 'c0000000-0000-4000-8000-000000000002'
const NEW = '10000000-0000-4000-8000-000000000001'
const OLD = '10000000-0000-4000-8000-000000000002'
const USER = '60000000-0000-4000-8000-000000000001'

type Row = Record<string, unknown>

/** An invented receipt from an invented supplier, filed from a connected mailbox. */
function item(overrides: Partial<QuestionItem> = {}, reading: Row = {}): QuestionItem {
  return {
    id: NEW,
    user_id: USER,
    status: 'received',
    source: 'email',
    created_at: '2026-12-21T15:16:00.000Z',
    document_id: 'doc-new',
    kind_hint: null,
    email_from: 'billing@example-saas.test',
    email_subject: 'Your receipt #4711',
    email_body_text: 'Thanks for your purchase.',
    email_received_at: '2026-12-21T15:15:00.000Z',
    resend_email_id: 'mail-new',
    channel_context: { mail_mailbox: 'owner@example-company.se' },
    extracted_data: {
      documentKind: 'receipt',
      supplier: { name: 'Example SaaS Inc.' },
      invoice: { invoiceNumber: '4711', invoiceDate: '2026-12-21', currency: 'USD' },
      totals: { total: 20 },
      ...reading,
    },
    matched_supplier_id: null,
    routed_to_arkiv_at: null,
    matched_transaction_id: null,
    created_supplier_invoice_id: null,
    created_journal_entry_id: null,
    sort_reason: null,
    handled_at: null,
    document_journal_entry_id: null,
    ...overrides,
  }
}

function twin(overrides: Row = {}, reading: Row = {}): Row {
  return {
    id: OLD,
    status: 'received',
    created_at: '2026-10-02T08:00:00.000Z',
    kind_hint: null,
    email_subject: 'Fwd: Your receipt #4711',
    resend_email_id: 'mail-old',
    extracted_data: { documentKind: 'receipt', supplier: { name: 'Example SaaS Inc.' }, invoice: { invoiceNumber: '4711', invoiceDate: '2026-12-21', currency: 'USD' }, totals: { total: 20 }, ...reading },
    routed_to_arkiv_at: null,
    matched_transaction_id: null,
    created_supplier_invoice_id: null,
    created_journal_entry_id: null,
    document_hold: null,
    ...overrides,
  }
}

const NO_EVIDENCE: InboxAnswer['evidence'] = { numberedCompany: null, theCompanys: false, toTheOwner: false, settled: null }

function answer(overrides: Partial<InboxAnswer> = {}): InboxAnswer {
  return { belongs: 'receiving', otherCompany: null, sameAs: null, sure: true, why: 'Kvitto till bolaget.', askedTwice: false, evidence: NO_EVIDENCE, ...overrides }
}

/** A client whose item read answers `row`, whose related reads answer `related`, and whose pages answer `pages`. */
function client(row: Row | null, related: Row[] = [], pages: Row[] = []) {
  const mock = createTableMockSupabase()
  mock.setTable('invoice_inbox_items', (calls) => {
    const single = calls.some((c) => c.method === 'maybeSingle')
    return single ? { data: row, error: null } : { data: related, error: null }
  })
  mock.setTable('document_pages', { data: pages, error: null })
  return { supabase: mock.supabase as unknown as SupabaseClient, mock }
}

const log = { warn: vi.fn(), info: vi.fn() }

/** The model answers in turn: the small model first, then the larger. */
function modelSays(...answers: Row[]) {
  for (const value of answers) generateStructured.mockResolvedValueOnce({ value, model: 'm', usage: {} })
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(resolveInboxBookedState).mockResolvedValue(new Map())
  vi.mocked(readArrivalIds).mockResolvedValue(new Map([[NEW, ['arrival-new']], [OLD, ['arrival-old']]]))
  vi.mocked(deleteInboxItem).mockResolvedValue({ ok: true, data: { id: NEW, deleted: true } })
  vi.mocked(companyRow).mockResolvedValue({ id: COMPANY, name: 'Example Company AB', org_number: '5560000000', entity_type: 'aktiebolag' } as never)
  vi.mocked(mailboxOwner).mockResolvedValue(USER)
  vi.mocked(otherCompaniesOf).mockResolvedValue([])
  vi.mocked(ownerName).mockResolvedValue('Owner Person')
  vi.mocked(bookedSuppliers).mockResolvedValue(['Example SaaS Inc.'])
  vi.mocked(supplierBooked).mockResolvedValue(false)
  vi.mocked(takeOutNoDocument).mockResolvedValue(true)
})

describe('actionFor: the answer held to the guarantees', () => {
  const sameAs = (booked: boolean, row = twin(), sameMail = false) => ({ id: OLD, booked, sameMail, row: row as never })

  it('acts on nothing it is not sure of', () => {
    expect(actionFor(item(), answer({ belongs: 'someone_else', sure: false }))).toBeNull()
    expect(actionFor(item(), answer({ sameAs: sameAs(true), sure: false }))).toBeNull()
  })

  it('takes out the arriving copy of a booked or an open item of the same total', () => {
    expect(actionFor(item(), answer({ sameAs: sameAs(true) }))).toEqual({ kind: 'copy', of: OLD, booked: true })
    expect(actionFor(item(), answer({ sameAs: sameAs(false) }))).toEqual({ kind: 'copy', of: OLD, booked: false })
  })

  it('of two open copies only the later one leaves, so two asked side by side never both go', () => {
    const later = twin({ created_at: '2026-12-22T09:00:00.000Z' })
    // The item came first: it stays, whatever the later one is asked.
    expect(actionFor(item(), answer({ sameAs: sameAs(false, later) }))).toBeNull()
    // A booked twin stays booked: the copy leaves, older or not.
    expect(actionFor(item(), answer({ sameAs: sameAs(true, later) }))).toEqual({ kind: 'copy', of: OLD, booked: true })
    // In the same instant, the id decides: exactly one of the pair leaves.
    const sameTime = twin({ created_at: '2026-12-21T15:16:00.000Z' })
    expect(actionFor(item(), answer({ sameAs: sameAs(false, sameTime) }))).toBeNull()
    expect(actionFor(item({ id: '10000000-0000-4000-8000-000000000003' }), answer({ sameAs: sameAs(false, sameTime) }))).toEqual({ kind: 'copy', of: OLD, booked: false })
    // An unknown arrival never takes an open copy out.
    expect(actionFor(item({ created_at: null }), answer({ sameAs: sameAs(false) }))).toBeNull()
  })

  it('never calls an item of another total, or the invoice a receipt pays, a copy', () => {
    expect(actionFor(item({ channel_context: null }), answer({ sameAs: sameAs(true, twin({}, { totals: { total: 21 } })) }))).toBeNull()
    const invoice = { documentKind: 'supplier_invoice', invoice: { invoiceNumber: 'INV-9', invoiceDate: '2026-12-01', dueDate: '2026-12-31', currency: 'USD' } }
    const receipt = { documentKind: 'receipt', invoice: { invoiceNumber: 'INV-9', invoiceDate: '2026-12-01', currency: 'USD' } }
    expect(actionFor(item({ channel_context: null }, receipt), answer({ sameAs: sameAs(true, twin({}, invoice)) }))).toBeNull()
  })

  it('moves to another company, takes out someone else\'s or nothing real, only from a mailbox', () => {
    const other = answer({ belongs: 'other_company', otherCompany: { companyId: OTHER, ownerUserId: USER } })
    expect(actionFor(item(), other)).toEqual({ kind: 'other_company', companyId: OTHER, ownerUserId: USER })
    expect(actionFor(item({ channel_context: null }), other)).toBeNull()
    // Filed here from another company already: never moved back.
    expect(actionFor(item({ channel_context: { mail_mailbox: 'owner@example-company.se', filed_from_company_id: OTHER } }), other)).toBeNull()

    expect(actionFor(item(), answer({ belongs: 'not_real' }))).toEqual({ kind: 'take_out', because: { id: 'not_the_companys', result: 'pass', detail: 'not_real' } })
    expect(actionFor(item({ channel_context: null }), answer({ belongs: 'someone_else' }))).toBeNull()
    expect(actionFor(item(), answer({ belongs: 'not_a_document' }))).toEqual({ kind: 'no_document' })
    expect(actionFor(item({ source: 'upload', channel_context: null }), answer({ belongs: 'not_a_document' }))).toBeNull()
  })

  it('never acts on the model alone against evidence that the document is the company\'s', () => {
    // A mail can say anything to the model: the buyer's number, the company's card or a booked supplier hold.
    const theCompanys = { ...NO_EVIDENCE, theCompanys: true }
    for (const belongs of ['someone_else', 'not_real', 'other_company'] as const) {
      expect(actionFor(item(), answer({ belongs, otherCompany: { companyId: OTHER, ownerUserId: USER }, evidence: theCompanys }))).toBeNull()
    }
    expect(actionFor(item({ channel_context: { mail_mailbox: 'owner@gmail.com' } }), answer({ belongs: 'private', evidence: theCompanys }))).toBeNull()
    // To the owner by name: never someone else's, nor moved on a guess; a private purchase of the owner's still is.
    const toTheOwner = { ...NO_EVIDENCE, toTheOwner: true }
    expect(actionFor(item(), answer({ belongs: 'someone_else', evidence: toTheOwner }))).toBeNull()
    expect(actionFor(item(), answer({ belongs: 'other_company', otherCompany: { companyId: OTHER, ownerUserId: USER }, evidence: toTheOwner }))).toBeNull()
    expect(actionFor(item({ channel_context: { mail_mailbox: 'owner@gmail.com' } }), answer({ belongs: 'private', evidence: toTheOwner }))).toMatchObject({ kind: 'take_out' })
  })

  it('moves a document whose buyer number names another of the owner\'s companies, whatever the model says', () => {
    const numbered = { ...NO_EVIDENCE, numberedCompany: { companyId: OTHER, ownerUserId: USER } }
    expect(actionFor(item(), answer({ belongs: 'receiving', sure: false, evidence: numbered }))).toEqual({ kind: 'other_company', companyId: OTHER, ownerUserId: USER })
    expect(actionFor(item({ channel_context: { mail_mailbox: 'owner@example-company.se', filed_from_company_id: OTHER } }), answer({ evidence: numbered }))).toBeNull()
  })

  it('takes out a copy only when the readings prove it too: the model\'s word alone is not enough', () => {
    const unproven = twin({ email_subject: 'Something else' }, { invoice: { invoiceNumber: '9999', invoiceDate: '2026-11-03', currency: 'USD' } })
    expect(actionFor(item(), answer({ sameAs: sameAs(true, unproven) }))).toBeNull()
    // Inside one mail every file shares the subject: only the number proves it.
    const sameMailBySubject = twin({ email_subject: 'Your receipt #4711' }, { invoice: { invoiceNumber: null, invoiceDate: '2026-12-21', currency: 'USD' } })
    expect(actionFor(item({}, { invoice: { invoiceNumber: null, invoiceDate: '2026-12-21', currency: 'USD' } }), answer({ sameAs: sameAs(true, sameMailBySubject, true) }))).toBeNull()
  })

  it('goes by the mailbox door where no address is stamped, as the no-document check does; another company and private need the address', () => {
    const doorOnly = item({ channel_context: { intake_source: 'mailbox' } })
    expect(actionFor(doorOnly, answer({ belongs: 'not_a_document' }))).toEqual({ kind: 'no_document' })
    expect(actionFor(doorOnly, answer({ belongs: 'someone_else' }))).toMatchObject({ kind: 'take_out' })
    expect(actionFor(doorOnly, answer({ belongs: 'other_company', otherCompany: { companyId: OTHER, ownerUserId: USER } }))).toBeNull()
    expect(actionFor(doorOnly, answer({ belongs: 'private' }))).toBeNull()
  })

  it('takes out a private purchase only from a personal mailbox', () => {
    expect(actionFor(item({ channel_context: { mail_mailbox: 'owner@gmail.com' } }), answer({ belongs: 'private' }))).toEqual({
      kind: 'take_out',
      because: { id: 'private_purchase', result: 'pass', detail: null },
    })
    expect(actionFor(item(), answer({ belongs: 'private' }))).toBeNull()
  })
})

describe('actionFor: dealt with already', () => {
  const settled = { invoiceId: 'si-1', status: 'credited' }

  it('takes a mail about a settled invoice out, though the invoice is the company\'s own', () => {
    expect(actionFor(item(), answer({ belongs: 'handled', evidence: { ...NO_EVIDENCE, theCompanys: true, settled } }))).toEqual({
      kind: 'take_out',
      because: { id: 'invoice_settled', result: 'pass', detail: 'credited' },
    })
  })

  it('stays without the registered invoice that proves it, when unsure, and through any other door', () => {
    expect(actionFor(item(), answer({ belongs: 'handled' }))).toBeNull()
    expect(actionFor(item(), answer({ belongs: 'handled', sure: false, evidence: { ...NO_EVIDENCE, settled } }))).toBeNull()
    expect(actionFor(item({ source: 'upload', channel_context: null }), answer({ belongs: 'handled', evidence: { ...NO_EVIDENCE, settled } }))).toBeNull()
    // The proof alone moves nothing either: the model may see that the mail asks for something else.
    expect(actionFor(item(), answer({ belongs: 'receiving', evidence: { ...NO_EVIDENCE, settled } }))).toBeNull()
  })
})

describe('askInboxQuestion: what the company has said and decided', () => {
  const REMINDER = { documentKind: 'supplier_invoice', invoice: { invoiceNumber: '4711', invoiceDate: '2026-03-31', dueDate: '2026-04-14', currency: 'SEK' }, totals: { total: 140 } }
  const registered = (overrides: Row = {}): Row => ({
    id: 'si-1',
    supplier_id: 'sup-1',
    supplier_invoice_number: '4711',
    invoice_date: '2026-03-31',
    total: 140,
    currency: 'SEK',
    status: 'credited',
    paid_at: null,
    document_id: 'doc-registered',
    supplier: { name: 'Example SaaS Inc. (Sweden)' },
    ...overrides,
  })
  const shown = () => JSON.parse(generateStructured.mock.calls[0][0].prompt)
  const belongsEnum = () => generateStructured.mock.calls[0][0].schema.jsonSchema.properties.belongs.enum
  const says = (belongs: string, sure = true) => ({ belongs, same_as: 'none', sure, why: null })

  it('shows the saved facts, how long past due the document is, and today', async () => {
    vi.useFakeTimers({ now: new Date('2026-12-28T12:00:00Z'), toFake: ['Date'] })
    try {
      const { supabase, mock } = client(null)
      mock.setTable('agent_memory', { data: [{ id: 'f2', content: 'Kortet hos Exempelbanken är ägarens privata.' }, { id: 'f1', content: 'Bolaget hyr kontor.' }], error: null })
      modelSays(says('receiving'))
      await askInboxQuestion(supabase, COMPANY, item({}, REMINDER), log)
      expect(shown()).toMatchObject({ today: '2026-12-28', saved_facts: ['Kortet hos Exempelbanken är ägarens privata.', 'Bolaget hyr kontor.'], document: { days_past_due: 258 } })
      // Nothing registered under the number: "dealt with already" is not offered.
      expect(shown().registered_invoices).toEqual([])
      expect(belongsEnum()).not.toContain('handled')
    } finally {
      vi.useRealTimers()
    }
  })

  it('shows only people\'s decisions, and no removal from a supplier the company books', async () => {
    const { supabase, mock } = client(null)
    mock.setTable('invoice_inbox_items', (calls) =>
      calls.some((c) => c.args[1] === 'person_returned')
        ? { data: [{ created_at: '2026-12-20T08:00:00Z', supplier: 'Kept Shop', email_from: null, email_subject: null }], error: null }
        : { data: [], error: null },
    )
    mock.setTable('suggestion_log', {
      data: [
        { created_at: '2026-12-21T08:00:00Z', supplier: 'Private Gym', email_from: 'gym@example.com', email_subject: 'Faktura' },
        // The company books this one: the removal was a copy, and says nothing about the supplier.
        { created_at: '2026-12-10T08:00:00Z', supplier: 'EXAMPLE SAAS, INC', email_from: null, email_subject: null },
      ],
      error: null,
    })
    modelSays(says('receiving'))
    await askInboxQuestion(supabase, COMPANY, item(), log)
    expect(mock.findCalls('suggestion_log', 'eq')).toContainEqual(['actor_type', 'user'])
    expect(shown().people_decided).toEqual([
      { decided: 'kept', on: '2026-12-20', supplier: 'Kept Shop', from: null, subject: null },
      { decided: 'removed', on: '2026-12-21', supplier: 'Private Gym', from: 'gym@example.com', subject: 'Faktura' },
    ])
  })

  it('finds the credited invoice a reminder is about, and asks the larger model though the small one keeps it', async () => {
    const { supabase, mock } = client(null)
    mock.setTable('supplier_invoices', [{ data: [registered()], error: null }, { data: [{ credited_invoice_id: 'si-1', created_at: '2026-12-22T10:00:00Z' }], error: null }])
    modelSays(says('receiving'), says('handled'))
    const reminder = item({ matched_supplier_id: 'sup-1' }, REMINDER)
    const got = await askInboxQuestion(supabase, COMPANY, reminder, log)
    expect(belongsEnum()).toContain('handled')
    expect(shown().registered_invoices).toEqual([expect.objectContaining({ number: '4711', status: 'credited', settled: '2026-12-22', settles_this: true })])
    expect(got).toMatchObject({ belongs: 'handled', askedTwice: true, evidence: { theCompanys: true, settled: { invoiceId: 'si-1', status: 'credited' } } })
    expect(actionFor(reminder, got as InboxAnswer)).toMatchObject({ kind: 'take_out', because: { id: 'invoice_settled' } })
  })

  it('is not offered "dealt with already" for an invoice registered but still to pay', async () => {
    const { supabase, mock } = client(null)
    mock.setTable('supplier_invoices', { data: [registered({ status: 'registered' })], error: null })
    modelSays(says('receiving'))
    expect(await askInboxQuestion(supabase, COMPANY, item({ matched_supplier_id: 'sup-1' }, REMINDER), log)).toMatchObject({ askedTwice: false, evidence: { settled: null } })
    expect(shown().registered_invoices).toEqual([expect.objectContaining({ status: 'registered', settles_this: false })])
    expect(belongsEnum()).not.toContain('handled')
  })

  it('is asked without what could not be read', async () => {
    const { supabase, mock } = client(null)
    for (const table of ['agent_memory', 'suggestion_log', 'supplier_invoices']) mock.setTable(table, { data: null, error: { message: 'down' } })
    modelSays(says('receiving'))
    expect(await askInboxQuestion(supabase, COMPANY, item(), log)).toMatchObject({ belongs: 'receiving', evidence: { settled: null } })
    expect(shown()).toMatchObject({ saved_facts: [], people_decided: [], registered_invoices: [] })
    expect(log.warn).toHaveBeenCalledWith('inbox question: asked without context', expect.objectContaining({ what: 'saved facts', reason: expect.stringContaining('down') }))
  })
})

describe('askInboxQuestion', () => {
  it('asks the small model once when it keeps the document as the company\'s own and new', async () => {
    const { supabase } = client(null)
    modelSays({ belongs: 'receiving', same_as: 'none', sure: true, why: 'Bolagets kvitto.' })
    const got = await askInboxQuestion(supabase, COMPANY, item(), log)
    expect(got).toMatchObject({ belongs: 'receiving', sameAs: null, askedTwice: false })
    expect(generateStructured).toHaveBeenCalledTimes(1)
    expect(generateStructured.mock.calls[0][0]).toMatchObject({ tier: 'extraction', meter: { feature: 'inbox_question', companyId: COMPANY } })
  })

  it('asks the larger model whenever the small one would move it, and acts on that answer', async () => {
    const { supabase } = client(null, [twin({ created_journal_entry_id: 'je-1' })])
    modelSays({ belongs: 'someone_else', same_as: 'none', sure: true, why: 'Ställd till en annan person.' }, { belongs: 'receiving', same_as: 'r1', sure: true, why: 'Samma kvitto som är bokfört.' })
    vi.mocked(resolveInboxBookedState).mockResolvedValue(new Map())
    const got = await askInboxQuestion(supabase, COMPANY, item(), log)
    expect(generateStructured.mock.calls.map((c) => c[0].tier)).toEqual(['extraction', 'assistant'])
    expect(got).toMatchObject({ belongs: 'receiving', sameAs: { id: OLD, booked: true }, askedTwice: true })
  })

  it('asks the larger model when the small one keeps it but is not sure', async () => {
    const { supabase } = client(null)
    modelSays({ belongs: 'receiving', same_as: 'none', sure: false, why: null }, { belongs: 'receiving', same_as: 'none', sure: true, why: null })
    expect(await askInboxQuestion(supabase, COMPANY, item(), log)).toMatchObject({ askedTwice: true })
    expect(generateStructured.mock.calls.map((c) => c[0].tier)).toEqual(['extraction', 'assistant'])
  })

  it('looks up earlier items by the document number first, however many share the amount', async () => {
    const { supabase, mock } = client(null)
    modelSays({ belongs: 'receiving', same_as: 'none', sure: true, why: null })
    await askInboxQuestion(supabase, COMPANY, item(), log)
    expect(mock.findCalls('invoice_inbox_items', 'eq')).toContainEqual(['extracted_data->invoice->>invoiceNumber', '4711'])
  })

  it('shows the model the document, the whole mail, the company and the earlier items', async () => {
    const { supabase } = client(null, [twin()], [{ page_no: 1, text: 'Receipt 4711 Example SaaS Inc. Total USD 20.00' }])
    modelSays({ belongs: 'receiving', same_as: 'none', sure: true, why: null })
    await askInboxQuestion(supabase, COMPANY, item(), log)
    const request = generateStructured.mock.calls[0][0]
    const shown = JSON.parse(request.prompt)
    expect(shown.document.text).toContain('Receipt 4711')
    expect(shown.mail).toMatchObject({ subject: 'Your receipt #4711', text: 'Thanks for your purchase.' })
    expect(shown.receiving).toMatchObject({ name: 'Example Company AB', org_number: '5560000000', books_suppliers: ['Example SaaS Inc.'] })
    expect(shown.earlier_items).toEqual([expect.objectContaining({ key: 'r1', state: 'open', number: '4711', same_mail_as_this: false })])
    expect(request.schema.jsonSchema.properties.same_as.enum).toEqual(['r1', 'none'])
  })

  it('reads the evidence no answer overrides: the buyer\'s number, the company\'s card, a supplier it books, the owner\'s name', async () => {
    const { supabase } = client(null)
    vi.mocked(otherCompaniesOf).mockResolvedValue([{ id: OTHER, name: 'Other Holding AB', org_number: '5560000001', entity_type: 'aktiebolag' }] as never)
    const ask = async (reading: Row, overrides: Partial<QuestionItem> = {}) => {
      modelSays({ belongs: 'receiving', same_as: 'none', sure: true, why: null })
      return (await askInboxQuestion(supabase, COMPANY, item(overrides, reading), log))?.evidence
    }
    expect(await ask({ supplier: { name: 'Unknown Shop' }, buyer: { name: 'Someone', orgNumber: '556000-0001' } })).toMatchObject({ numberedCompany: { companyId: OTHER, ownerUserId: USER }, theCompanys: false })
    expect(await ask({ buyer: { name: 'Someone', orgNumber: '556000-0000' } })).toMatchObject({ numberedCompany: null, theCompanys: true })
    expect(await ask({}, { matched_supplier_id: 'sup-1' })).toMatchObject({ theCompanys: true })
    expect(await ask({ supplier: { name: 'Unknown Shop' }, buyer: { name: 'Owner Person' } })).toMatchObject({ theCompanys: false, toTheOwner: true })
    // A supplier the company books is its own.
    expect(await ask({})).toMatchObject({ theCompanys: true })
  })

  it('counts a supplier booked once, past the most booked names the model is shown', async () => {
    const { supabase } = client(null)
    vi.mocked(bookedSuppliers).mockResolvedValue(['Example SaaS Inc.'])
    vi.mocked(supplierBooked).mockImplementation(async (_s, _c, name) => name === 'Rare Software Ltd')
    const ask = async (reading: Row) => {
      modelSays({ belongs: 'receiving', same_as: 'none', sure: true, why: null })
      return (await askInboxQuestion(supabase, COMPANY, item({}, reading), log))?.evidence
    }
    expect(await ask({ supplier: { name: 'Rare Software Ltd' }, buyer: { name: 'Owner Person' } })).toMatchObject({ theCompanys: true })
    expect(supplierBooked).toHaveBeenLastCalledWith(supabase, COMPANY, 'Rare Software Ltd')
    expect(await ask({ supplier: { name: 'Unknown Shop' }, buyer: { name: 'Owner Person' } })).toMatchObject({ theCompanys: false })
    // So a private answer leaves it where a person decides.
    const fromGmail = item({ channel_context: { mail_mailbox: 'owner@gmail.com' } })
    expect(actionFor(fromGmail, answer({ belongs: 'private', evidence: { ...NO_EVIDENCE, theCompanys: true } }))).toBeNull()
  })

  it('never shows a byrå\'s clients: past six other companies only the receiving one is asked about', async () => {
    vi.mocked(otherCompaniesOf).mockResolvedValue(Array.from({ length: 7 }, (_, i) => ({ id: `other-${i}`, name: `Client ${i}`, org_number: null, entity_type: null })) as never)
    const { supabase } = client(null)
    modelSays({ belongs: 'receiving', same_as: 'none', sure: true, why: null })
    await askInboxQuestion(supabase, COMPANY, item(), log)
    const request = generateStructured.mock.calls[0][0]
    expect(JSON.parse(request.prompt).other_companies_of_the_owner).toEqual([])
    expect(request.schema.jsonSchema.properties.belongs.enum).not.toContain('company_1')
  })

  it('asks nothing about an item a person placed, one already held, or a sales invoice of the company\'s own', async () => {
    const { supabase } = client(null)
    for (const held of [{ sort_reason: 'person_returned' }, { handled_at: '2026-12-22T09:00:00.000Z' }, { created_journal_entry_id: 'je-1' }, { matched_transaction_id: 'tx-1' }]) {
      expect(await askInboxQuestion(supabase, COMPANY, item(held), log)).toBeNull()
    }
    expect(generateStructured).not.toHaveBeenCalled()
  })

  it('leaves the item when no model answers', async () => {
    const { supabase } = client(null)
    generateStructured.mockRejectedValueOnce(new Error('throttled'))
    expect(await askInboxQuestion(supabase, COMPANY, item(), log)).toBeNull()
    expect(log.warn).toHaveBeenCalledWith('inbox question: no answer', expect.objectContaining({ tier: 'extraction', reason: 'throttled' }))
  })
})

describe('answerInboxDocument', () => {
  it('takes out the arriving copy of an open item, restorably, as the system', async () => {
    const { supabase } = client(item() as unknown as Row, [twin()])
    modelSays({ belongs: 'receiving', same_as: 'r1', sure: true, why: 'Samma kvitto finns redan.' }, { belongs: 'receiving', same_as: 'r1', sure: true, why: 'Samma kvitto finns redan.' })
    expect(await answerInboxDocument(supabase, COMPANY, NEW, {}, log)).toEqual({ left: true, action: 'copy', why: 'Samma kvitto finns redan.' })
    expect(runWithActor).toHaveBeenCalledWith({ type: 'system', label: INBOX_QUESTION_ACTOR_LABEL }, expect.any(Function))
    expect(deleteInboxItem).toHaveBeenCalledWith(expect.objectContaining({ companyId: COMPANY, userId: USER }), NEW, {
      because: { id: 'copy_of_open', result: 'pass', detail: 'model' },
    })
  })

  it('files another company\'s document there before it leaves here, and keeps it when the filing fails', async () => {
    vi.mocked(otherCompaniesOf).mockResolvedValue([{ id: OTHER, name: 'Other Holding AB', org_number: '5560000001', entity_type: 'aktiebolag' }] as never)
    // A supplier the receiving company does not book, and no number: the model's answer is all there is.
    vi.mocked(bookedSuppliers).mockResolvedValue([])
    const sayOther = () => modelSays({ belongs: 'company_1', same_as: 'none', sure: true, why: 'Köparen är holdingbolaget.' }, { belongs: 'company_1', same_as: 'none', sure: true, why: 'Köparen är holdingbolaget.' })

    const fileElsewhere = vi.fn().mockResolvedValue(undefined)
    sayOther()
    expect(await answerInboxDocument(client(item() as unknown as Row).supabase, COMPANY, NEW, { fileElsewhere }, log)).toMatchObject({ action: 'other_company' })
    expect(fileElsewhere).toHaveBeenCalledWith({ companyId: OTHER, ownerUserId: USER })
    expect(deleteInboxItem).toHaveBeenCalledWith(expect.anything(), NEW, { because: { id: 'filed_in_other_company', result: 'pass', detail: OTHER } })

    vi.mocked(deleteInboxItem).mockClear()
    sayOther()
    const failing = vi.fn().mockRejectedValue(new Error('download failed'))
    expect(await answerInboxDocument(client(item() as unknown as Row).supabase, COMPANY, NEW, { fileElsewhere: failing }, log)).toBeNull()
    expect(deleteInboxItem).not.toHaveBeenCalled()

    // Without the mailbox door at hand (the sorter's own call), it stays.
    sayOther()
    expect(await answerInboxDocument(client(item() as unknown as Row).supabase, COMPANY, NEW, {}, log)).toBeNull()
    expect(deleteInboxItem).not.toHaveBeenCalled()
  })

  it('hands a mail with no business document to the no-document removal, whose own rule must agree', async () => {
    const { supabase } = client(item() as unknown as Row)
    modelSays({ belongs: 'not_a_document', same_as: 'none', sure: true, why: 'En supportkonversation.' }, { belongs: 'not_a_document', same_as: 'none', sure: true, why: 'En supportkonversation.' })
    expect(await answerInboxDocument(supabase, COMPANY, NEW, {}, log)).toMatchObject({ action: 'no_document' })
    // The reading's own rule must agree before the mail's text is deleted: the removal asks it again.
    expect(takeOutNoDocument).toHaveBeenCalledWith(supabase, COMPANY, NEW, log)
    expect(deleteInboxItem).not.toHaveBeenCalled()
  })

  it('keeps the item when the larger model is not sure', async () => {
    const { supabase } = client(item() as unknown as Row)
    modelSays({ belongs: 'not_real', same_as: 'none', sure: true, why: 'Testorder.' }, { belongs: 'not_real', same_as: 'none', sure: false, why: 'Kan vara en testorder.' })
    expect(await answerInboxDocument(supabase, COMPANY, NEW, {}, log)).toBeNull()
    expect(deleteInboxItem).not.toHaveBeenCalled()
  })
})
