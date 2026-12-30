/**
 * Whose a mailbox purchase is (lib/operations/inbox-whose.ts): a number names
 * one of the owner's companies without asking; a document addressed to the
 * receiving company or to the owner, paid with the company's card or from a
 * supplier it books, stays without asking; otherwise the model answers, and
 * only a plain answer places it: another company, someone else, or not a real
 * purchase. Anything else, a failure included, leaves it.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createTableMockSupabase } from '@/tests/helpers'
import { companyNamedByNumber } from '@/lib/inkorg/private-purchase'

const generateStructured = vi.fn()
vi.mock('@/lib/ai', () => ({ getAiService: () => ({ generateStructured }) }))
vi.mock('@/lib/documents/bank-match/known-cards', () => ({
  readCardOf: (data: { payment?: { cardLast4?: string | null } | null } | null) => data?.payment?.cardLast4 ?? null,
  readKnownCards: vi.fn(),
}))
vi.mock('../inbox-private', () => ({ bookedSuppliers: vi.fn() }))

import { readKnownCards } from '@/lib/documents/bank-match/known-cards'
import { bookedSuppliers } from '../inbox-private'
import { MAX_COMPANIES_ASKED, placeMailboxDocument } from '../inbox-whose'

const RECEIVING = 'c0000000-0000-4000-8000-000000000001'
const OTHER = 'c0000000-0000-4000-8000-000000000002'
const ITEM = '10000000-0000-4000-8000-000000000001'
const OWNER = '60000000-0000-4000-8000-000000000001'

// Invented companies with valid organisationsnummer.
const RECEIVING_ROW = { id: RECEIVING, name: 'Rörelsebolaget AB', org_number: '556677-8899', entity_type: 'aktiebolag' }
const OTHER_ROW = { id: OTHER, name: 'Holdingbolaget AB', org_number: '559012-3450', entity_type: 'aktiebolag', archived_at: null }

/** An invented ad receipt, read out of the owner's mailbox. */
function item(overrides: Record<string, unknown> = {}, reading: Record<string, unknown> = {}) {
  return {
    id: ITEM,
    user_id: OWNER,
    status: 'received',
    document_id: 'doc-1',
    email_subject: 'Ditt kvitto',
    email_from: 'kvitto@annonser.example',
    email_body_text: 'Tack för ditt köp.',
    channel_context: { intake_source: 'mailbox', mail_mailbox: 'agaren@foretaget.example' },
    extracted_data: {
      documentKind: 'receipt',
      supplier: { name: 'Påhittade Annonser Ltd' },
      buyer: null,
      payment: { method: 'card', cardLast4: '4242' },
      totals: { total: 1200 },
      invoice: { currency: 'SEK' },
      lineItems: [{ description: 'Annonser december' }],
      ...reading,
    },
    matched_supplier_id: null,
    routed_to_arkiv_at: null,
    matched_transaction_id: null,
    created_supplier_invoice_id: null,
    created_journal_entry_id: null,
    sort_reason: null,
    handled_at: null,
    document_hold: null,
    ...overrides,
  }
}

function setup(row: Record<string, unknown>, opts: { memberships?: unknown[]; others?: unknown[] } = {}) {
  const mock = createTableMockSupabase()
  mock.setTable('invoice_inbox_items', { data: row })
  mock.setTable('mail_connections', { data: [{ connected_by: OWNER, email_address: 'agaren@foretaget.example' }] })
  mock.setTable('profiles', { data: { full_name: 'Ägare Påhittadsson' } })
  mock.setTable('company_members', {
    data: opts.memberships ?? [
      { company_id: RECEIVING, role: 'owner' },
      { company_id: OTHER, role: 'owner' },
    ],
  })
  // The other companies (read with .in), then the receiving one (read with .eq).
  mock.setTable('companies', (calls) =>
    calls.some((c) => c.method === 'in') ? { data: opts.others ?? [OTHER_ROW] } : { data: RECEIVING_ROW },
  )
  return mock.supabase as unknown as SupabaseClient
}

const log = { warn: vi.fn() }

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(readKnownCards).mockResolvedValue(new Set())
  vi.mocked(bookedSuppliers).mockResolvedValue([])
  generateStructured.mockResolvedValue({ value: { answer: 'company_1', reason: 'Holdingbolagets kort och annonskonto' } })
})

describe('companyNamedByNumber', () => {
  const companies = [RECEIVING_ROW, OTHER_ROW]
  it('names the one company whose organisationsnummer or VAT number the buyer carries', () => {
    expect(companyNamedByNumber({ orgNumber: '5590123450' }, companies)?.id).toBe(OTHER)
    expect(companyNamedByNumber({ vatNumber: 'SE 559012345001' }, companies)?.id).toBe(OTHER)
    expect(companyNamedByNumber({ orgNumber: '556677-8899' }, companies)?.id).toBe(RECEIVING)
  })
  it('names none for no number, a number of no company here, or a name alone', () => {
    expect(companyNamedByNumber(null, companies)).toBeNull()
    expect(companyNamedByNumber({ orgNumber: '5560000001' }, companies)).toBeNull()
    expect(companyNamedByNumber({ orgNumber: null, vatNumber: null }, companies)).toBeNull()
  })
})

describe('placeMailboxDocument', () => {
  it('places a document whose buyer number is the other company there, without asking the model', async () => {
    const supabase = setup(item({}, { buyer: { name: 'Holdingbolaget AB', orgNumber: '559012-3450' } }))
    expect(await placeMailboxDocument(supabase, RECEIVING, ITEM, log)).toEqual({
      kind: 'other_company',
      companyId: OTHER,
      ownerUserId: OWNER,
      basis: 'number',
      reason: null,
    })
    expect(generateStructured).not.toHaveBeenCalled()
  })

  it('keeps without asking: addressed to the company or to the owner, its card, its supplier', async () => {
    for (const buyer of [{ orgNumber: '5566778899' }, { name: 'Rörelsebolaget AB' }, { name: 'Ägare Mellannamn Påhittadsson' }]) {
      expect(await placeMailboxDocument(setup(item({}, { buyer })), RECEIVING, ITEM, log)).toBeNull()
    }
    vi.mocked(readKnownCards).mockImplementationOnce(async () => new Set(['4242']))
    expect(await placeMailboxDocument(setup(item()), RECEIVING, ITEM, log)).toBeNull()
    vi.mocked(bookedSuppliers).mockImplementation(async (_s, companyId) => (companyId === RECEIVING ? ['Påhittade Annonser Ltd'] : []))
    expect(await placeMailboxDocument(setup(item()), RECEIVING, ITEM, log)).toBeNull()
    expect(await placeMailboxDocument(setup(item({ matched_supplier_id: 'sup-1' })), RECEIVING, ITEM, log)).toBeNull()
    expect(generateStructured).not.toHaveBeenCalled()
  })

  it('numberOnly: places on the buyer number, and asks no model where the number decides nothing', async () => {
    const numbered = setup(item({}, { buyer: { name: 'Holdingbolaget AB', orgNumber: '559012-3450' } }))
    expect(await placeMailboxDocument(numbered, RECEIVING, ITEM, log, { numberOnly: true })).toMatchObject({ kind: 'other_company', companyId: OTHER, basis: 'number' })
    vi.mocked(readKnownCards).mockImplementation(async (_s, companyId) => new Set(companyId === OTHER ? ['4242'] : []))
    expect(await placeMailboxDocument(setup(item()), RECEIVING, ITEM, log, { numberOnly: true })).toBeNull()
    expect(generateStructured).not.toHaveBeenCalled()
  })

  it('asks the model when nothing certain says, and places what it names as the other company there', async () => {
    vi.mocked(readKnownCards).mockImplementation(async (_s, companyId) => new Set(companyId === OTHER ? ['4242'] : []))
    vi.mocked(bookedSuppliers).mockImplementation(async (_s, companyId) => (companyId === OTHER ? ['Påhittade Annonser Ltd'] : []))
    const result = await placeMailboxDocument(setup(item()), RECEIVING, ITEM, log)
    expect(result).toEqual({ kind: 'other_company', companyId: OTHER, ownerUserId: OWNER, basis: 'model', reason: 'Holdingbolagets kort och annonskonto' })
    const request = generateStructured.mock.calls[0][0]
    const shown = JSON.parse(request.prompt)
    expect(shown.mailbox_owner).toBe('Ägare Påhittadsson')
    expect(shown.companies).toEqual([
      expect.objectContaining({ key: 'receiving', name: 'Rörelsebolaget AB', knows_the_card_that_paid: false, books_suppliers: [] }),
      expect.objectContaining({ key: 'company_1', name: 'Holdingbolaget AB', knows_the_card_that_paid: true, books_suppliers: ['Påhittade Annonser Ltd'] }),
    ])
    expect(shown.document).toEqual(expect.objectContaining({ supplier: 'Påhittade Annonser Ltd', lines: ['Annonser december'], mail_excerpt: 'Tack för ditt köp.' }))
    expect(request.schema.jsonSchema.properties.answer.enum).toEqual(['receiving', 'company_1', 'someone_else', 'not_real', 'unsure'])
  })

  it("takes out what the model plainly reads as someone else's or as no real purchase, even with no other company", async () => {
    // An invented household-cleaning invoice to a private customer, and an invented test order.
    generateStructured.mockResolvedValueOnce({ value: { answer: 'someone_else', reason: 'Hemstäd till en privatperson' } })
    const toAPerson = item({}, { documentKind: 'supplier_invoice', buyer: { name: 'Påhittad Privatkund' }, supplier: { name: 'Städbolaget AB' } })
    expect(await placeMailboxDocument(setup(toAPerson, { memberships: [{ company_id: RECEIVING, role: 'owner' }] }), RECEIVING, ITEM, log)).toEqual({
      kind: 'not_the_companys',
      why: 'someone_else',
      reason: 'Hemstäd till en privatperson',
    })
    generateStructured.mockResolvedValueOnce({ value: { answer: 'not_real', reason: 'Testorder till test@example.com' } })
    const testOrder = item({ email_body_text: 'Hej Test Testsson, tack för din beställning' }, { documentKind: 'other', totals: { total: 503.42 } })
    expect(await placeMailboxDocument(setup(testOrder), RECEIVING, ITEM, log)).toEqual({ kind: 'not_the_companys', why: 'not_real', reason: 'Testorder till test@example.com' })
  })

  it('leaves it when the model names the receiving company, is not sure, answers outside the list, or fails', async () => {
    for (const answer of [
      { value: { answer: 'receiving', reason: null } },
      { value: { answer: 'unsure', reason: null } },
      { value: { answer: 'company_9', reason: null } },
    ]) {
      generateStructured.mockResolvedValueOnce(answer)
      expect(await placeMailboxDocument(setup(item()), RECEIVING, ITEM, log)).toBeNull()
    }
    generateStructured.mockRejectedValueOnce(new Error('throttled'))
    expect(await placeMailboxDocument(setup(item()), RECEIVING, ITEM, log)).toBeNull()
  })

  it('never looks at an item from no mailbox, filed here by another company, placed by a person, held, its own sale, unread or no purchase', async () => {
    const rows = [
      item({ channel_context: { intake_source: 'intake_email' } }),
      item({ channel_context: { intake_source: 'mailbox', mail_mailbox: 'agaren@foretaget.example', filed_from_company_id: OTHER } }),
      item({ sort_reason: 'person_returned' }),
      item({ handled_at: '2026-12-24T10:00:00Z' }),
      item({ created_supplier_invoice_id: 'si-1' }),
      item({}, { sellerIsOwnCompany: true, documentKind: 'other', supplier: { name: null } }),
      item({ extracted_data: null }),
      item({}, { documentKind: 'other', totals: { total: null } }),
    ]
    for (const row of rows) expect(await placeMailboxDocument(setup(row), RECEIVING, ITEM, log)).toBeNull()
    expect(generateStructured).not.toHaveBeenCalled()
  })

  it('shows no company the owner may not book in, and none past the cap: only someone else or not real can act then', async () => {
    const viewerOnly = [
      { company_id: RECEIVING, role: 'owner' },
      { company_id: OTHER, role: 'viewer' },
    ]
    generateStructured.mockResolvedValueOnce({ value: { answer: 'unsure', reason: null } })
    await placeMailboxDocument(setup(item(), { memberships: viewerOnly }), RECEIVING, ITEM, log)
    expect(generateStructured.mock.calls[0][0].schema.jsonSchema.properties.answer.enum).toEqual(['receiving', 'someone_else', 'not_real', 'unsure'])

    const many = Array.from({ length: MAX_COMPANIES_ASKED + 1 }, (_, i) => ({ ...OTHER_ROW, id: `c0000000-0000-4000-8000-00000000010${i}`, org_number: null }))
    const memberships = [{ company_id: RECEIVING, role: 'owner' }, ...many.map((c) => ({ company_id: c.id, role: 'member' }))]
    generateStructured.mockResolvedValueOnce({ value: { answer: 'unsure', reason: null } })
    expect(await placeMailboxDocument(setup(item(), { memberships, others: many }), RECEIVING, ITEM, log)).toBeNull()
    expect(generateStructured.mock.calls[1][0].schema.jsonSchema.properties.answer.enum).toEqual(['receiving', 'someone_else', 'not_real', 'unsure'])
  })
})
