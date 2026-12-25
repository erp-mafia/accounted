/**
 * Which of the mailbox owner's companies a mailbox document belongs to
 * (lib/operations/inbox-whose.ts): a number names the company without asking;
 * a document addressed to the receiving company, or paid with its card, stays
 * without asking; otherwise the model names the company, and only another
 * company named plainly moves it. Anything else, a failure included, leaves it.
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
import { MAX_COMPANIES_ASKED, whoseMailboxDocument } from '../inbox-whose'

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
    channel_context: { intake_source: 'mailbox', mail_mailbox: 'agaren@gmail.com' },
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
  mock.setTable('mail_connections', { data: [{ connected_by: OWNER, email_address: 'agaren@gmail.com' }] })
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
  generateStructured.mockResolvedValue({ value: { company: 'company_1', reason: 'Holdingbolagets kort och annonskonto' } })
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

describe('whoseMailboxDocument', () => {
  it('moves a document whose buyer number is the other company, without asking the model', async () => {
    const supabase = setup(item({}, { buyer: { name: 'Holdingbolaget AB', orgNumber: '559012-3450' } }))
    expect(await whoseMailboxDocument(supabase, RECEIVING, ITEM, log)).toEqual({ companyId: OTHER, ownerUserId: OWNER, basis: 'number', reason: null })
    expect(generateStructured).not.toHaveBeenCalled()
  })

  it('keeps a document addressed to the receiving company, by number or by name, without asking', async () => {
    for (const buyer of [{ orgNumber: '5566778899' }, { name: 'Rörelsebolaget AB' }]) {
      expect(await whoseMailboxDocument(setup(item({}, { buyer })), RECEIVING, ITEM, log)).toBeNull()
    }
    expect(generateStructured).not.toHaveBeenCalled()
  })

  it('keeps a document paid with a card the receiving company knows, without asking', async () => {
    vi.mocked(readKnownCards).mockImplementation(async (_s, companyId) => new Set(companyId === RECEIVING ? ['4242'] : []))
    expect(await whoseMailboxDocument(setup(item()), RECEIVING, ITEM, log)).toBeNull()
    expect(generateStructured).not.toHaveBeenCalled()
  })

  it('asks the model when nothing certain says, and moves what it names as the other company', async () => {
    vi.mocked(readKnownCards).mockImplementation(async (_s, companyId) => new Set(companyId === OTHER ? ['4242'] : []))
    vi.mocked(bookedSuppliers).mockImplementation(async (_s, companyId) => (companyId === OTHER ? ['Påhittade Annonser Ltd'] : []))
    const result = await whoseMailboxDocument(setup(item()), RECEIVING, ITEM, log)
    expect(result).toEqual({ companyId: OTHER, ownerUserId: OWNER, basis: 'model', reason: 'Holdingbolagets kort och annonskonto' })
    const shown = JSON.parse(generateStructured.mock.calls[0][0].prompt)
    expect(shown.companies).toEqual([
      expect.objectContaining({ key: 'receiving', name: 'Rörelsebolaget AB', knows_the_card_that_paid: false, books_suppliers: [] }),
      expect.objectContaining({ key: 'company_1', name: 'Holdingbolaget AB', knows_the_card_that_paid: true, books_suppliers: ['Påhittade Annonser Ltd'] }),
    ])
    expect(shown.document).toEqual(expect.objectContaining({ supplier: 'Påhittade Annonser Ltd', lines: ['Annonser december'] }))
    expect(generateStructured.mock.calls[0][0].schema.jsonSchema.properties.company.enum).toEqual(['receiving', 'company_1', 'unsure'])
  })

  it('leaves it when the model names the receiving company, is not sure, answers outside the list, or fails', async () => {
    for (const answer of [
      { value: { company: 'receiving', reason: null } },
      { value: { company: 'unsure', reason: null } },
      { value: { company: 'company_9', reason: null } },
    ]) {
      generateStructured.mockResolvedValueOnce(answer)
      expect(await whoseMailboxDocument(setup(item()), RECEIVING, ITEM, log)).toBeNull()
    }
    generateStructured.mockRejectedValueOnce(new Error('throttled'))
    expect(await whoseMailboxDocument(setup(item()), RECEIVING, ITEM, log)).toBeNull()
  })

  it('never looks at an item from no mailbox, one filed here by another company, one a person placed, or a sale of its own', async () => {
    const rows = [
      item({ channel_context: { intake_source: 'intake_email' } }),
      item({ channel_context: { intake_source: 'mailbox', mail_mailbox: 'agaren@gmail.com', filed_from_company_id: OTHER } }),
      item({ sort_reason: 'person_returned' }),
      item({ handled_at: '2026-12-24T10:00:00Z' }),
      item({ created_supplier_invoice_id: 'si-1' }),
      item({}, { sellerIsOwnCompany: true, documentKind: 'other', supplier: { name: null } }),
      item({ extracted_data: null }),
    ]
    for (const row of rows) expect(await whoseMailboxDocument(setup(row), RECEIVING, ITEM, log)).toBeNull()
    expect(generateStructured).not.toHaveBeenCalled()
  })

  it('leaves it when the owner keeps no other company they may book in', async () => {
    const viewerOnly = [
      { company_id: RECEIVING, role: 'owner' },
      { company_id: OTHER, role: 'viewer' },
    ]
    expect(await whoseMailboxDocument(setup(item(), { memberships: viewerOnly }), RECEIVING, ITEM, log)).toBeNull()
    const archived = [{ ...OTHER_ROW, archived_at: '2026-01-01T00:00:00Z' }]
    expect(await whoseMailboxDocument(setup(item(), { others: archived }), RECEIVING, ITEM, log)).toBeNull()
    expect(generateStructured).not.toHaveBeenCalled()
  })

  it('guesses among no more companies than it shows: past the cap only a number moves it', async () => {
    const many = Array.from({ length: MAX_COMPANIES_ASKED + 1 }, (_, i) => ({ ...OTHER_ROW, id: `c0000000-0000-4000-8000-00000000010${i}`, org_number: null }))
    const memberships = [{ company_id: RECEIVING, role: 'owner' }, ...many.map((c) => ({ company_id: c.id, role: 'member' }))]
    expect(await whoseMailboxDocument(setup(item(), { memberships, others: many }), RECEIVING, ITEM, log)).toBeNull()
    expect(generateStructured).not.toHaveBeenCalled()
  })
})
