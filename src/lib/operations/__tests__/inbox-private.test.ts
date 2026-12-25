/**
 * A private purchase out of the owner's own mailbox leaves the Inkorg
 * (lib/operations/inbox-private.ts): only from a personal mailbox, only
 * without evidence that it is the company's, and only when the model reads it
 * as plainly private. Anything else, a failure included, leaves it asking as
 * before.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createTableMockSupabase } from '@/tests/helpers'
import { addressedToCompany, buyerNamedAsAnotherCompany, companyEvidenceOf, isPersonalMailbox } from '@/lib/inkorg/private-purchase'

const generateStructured = vi.fn()
vi.mock('@/lib/ai', () => ({ getAiService: () => ({ generateStructured }) }))
vi.mock('@/lib/documents/inbox-item-actions', () => ({ deleteInboxItem: vi.fn() }))
vi.mock('@/lib/documents/bank-match/known-cards', () => ({
  readCardOf: (data: { payment?: { cardLast4?: string | null } | null } | null) => data?.payment?.cardLast4 ?? null,
  readKnownCards: vi.fn(),
}))
vi.mock('@/lib/documents/inbox-extraction/extract-invoice-fields', () => ({
  fetchOwnCompanyIdentity: vi.fn(async () => ({ name: 'Exempelbolaget AB', orgNumber: '5560000001', companyId: 'c' })),
}))
vi.mock('@/lib/bookkeeping/actor-context-node', () => ({
  runWithActor: vi.fn((_actor: unknown, fn: () => Promise<unknown>) => fn()),
}))

import { deleteInboxItem } from '@/lib/documents/inbox-item-actions'
import { readKnownCards } from '@/lib/documents/bank-match/known-cards'
import { runWithActor } from '@/lib/bookkeeping/actor-context-node'
import { INBOX_PRIVATE_ACTOR_LABEL, takeOutPrivatePurchase } from '../inbox-private'

const COMPANY = 'c0000000-0000-4000-8000-000000000001'
const ITEM = '10000000-0000-4000-8000-000000000001'
const USER = '60000000-0000-4000-8000-000000000001'

/** An invented commute ticket, read out of the owner's personal mailbox. */
function item(overrides: Record<string, unknown> = {}, reading: Record<string, unknown> = {}) {
  return {
    id: ITEM,
    user_id: USER,
    status: 'received',
    document_id: 'doc-1',
    kind_hint: null,
    email_subject: 'Betalningsbekräftelse - Påhittad Trafik',
    email_from: 'kvitto@trafik.example',
    channel_context: { intake_source: 'mailbox', mail_mailbox: 'agaren@gmail.com' },
    extracted_data: {
      documentKind: 'receipt',
      supplier: { name: 'Påhittad Trafik AB' },
      buyer: null,
      payment: { method: 'swish', cardLast4: null },
      totals: { total: 38 },
      invoice: { currency: 'SEK' },
      lineItems: [{ description: 'Enkelbiljett zon A' }],
      ...reading,
    },
    matched_supplier_id: null,
    routed_to_arkiv_at: null,
    matched_transaction_id: null,
    created_supplier_invoice_id: null,
    created_journal_entry_id: null,
    document_hold: null,
    ...overrides,
  }
}

function setup(row: Record<string, unknown>, bookedFromSupplier: unknown[] = []) {
  const mock = createTableMockSupabase()
  // The item, then the supplier check, then the suppliers the company books.
  mock.setTable('invoice_inbox_items', [{ data: row }, { data: bookedFromSupplier }, { data: [{ name: 'Molnleverantören Inc' }] }])
  mock.setTable('companies', { data: { entity_type: 'aktiebolag' } })
  return mock.supabase as unknown as SupabaseClient
}

const log = { warn: vi.fn() }

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(readKnownCards).mockResolvedValue(new Set())
  vi.mocked(deleteInboxItem).mockResolvedValue({ ok: true, data: { id: ITEM, deleted: true } })
  generateStructured.mockResolvedValue({ value: { verdict: 'private', reason: 'Pendlarbiljett' } })
})

describe('isPersonalMailbox', () => {
  it('knows the public mail services, a country domain included, and nothing else', () => {
    for (const address of ['agaren@gmail.com', 'Agaren@Hotmail.SE', 'a@outlook.com', 'a@icloud.com', 'a@proton.me', 'a@yahoo.co.uk']) {
      expect(isPersonalMailbox(address)).toBe(true)
    }
    for (const address of ['ekonomi@foretaget.example', 'a@gmail.com.foretaget.example', 'gmail.com', null, '']) {
      expect(isPersonalMailbox(address)).toBe(false)
    }
  })
})

describe('companyEvidenceOf', () => {
  const identity = { name: 'Exempelbolaget AB', orgNumber: '556000-0001' }
  it('reads the company as the buyer by its number, its VAT number or its name', () => {
    expect(addressedToCompany({ orgNumber: '5560000001' }, identity)).toBe(true)
    expect(addressedToCompany({ name: 'Någon Person', vatNumber: 'SE556000000101' }, identity)).toBe(true)
    expect(addressedToCompany({ name: 'EXEMPELBOLAGET' }, identity)).toBe(true)
    expect(addressedToCompany({ name: 'Någon Person' }, identity)).toBe(false)
    expect(addressedToCompany(null, identity)).toBe(false)
  })

  it('takes the company card and a known supplier as evidence too', () => {
    expect(companyEvidenceOf({ buyer: null }, { identity, cardKnown: true, supplierKnown: false })).toBe('card')
    expect(companyEvidenceOf({ buyer: null }, { identity, cardKnown: false, supplierKnown: true })).toBe('supplier')
    expect(companyEvidenceOf({ buyer: null }, { identity, cardKnown: false, supplierKnown: false })).toBeNull()
  })
})

describe('buyerNamedAsAnotherCompany', () => {
  const identity = { name: 'Exempelbolaget AB', orgNumber: '556000-0001' }

  it('reads a buyer named as plainly another company, with no number on it', () => {
    expect(buyerNamedAsAnotherCompany({ name: 'Solgläntan Bygg AB' }, identity)).toBe(true)
    expect(buyerNamedAsAnotherCompany({ name: 'Solgläntan Bygg Aktiebolag' }, identity)).toBe(true)
    expect(buyerNamedAsAnotherCompany({ name: 'Northwind Trading Ltd.' }, identity)).toBe(true)
    // The address a reading carries under the name does not hide it.
    expect(buyerNamedAsAnotherCompany({ name: 'Solgläntan Bygg AB\nStorgatan 1\n111 11 Stockholm' }, identity)).toBe(true)
  })

  it('never reads the company itself, by any honest difference in its name', () => {
    expect(buyerNamedAsAnotherCompany({ name: 'EXEMPELBOLAGET AB' }, identity)).toBe(false)
    expect(buyerNamedAsAnotherCompany({ name: 'Exempel bolaget AB' }, identity)).toBe(false)
    expect(buyerNamedAsAnotherCompany({ name: 'Exempelbolagat AB' }, identity)).toBe(false)
    expect(buyerNamedAsAnotherCompany({ name: 'Exempelbölaget AB' }, identity)).toBe(false)
    expect(buyerNamedAsAnotherCompany({ name: 'Exempelbolaget Norr AB' }, identity)).toBe(false)
    // A word in common is enough to leave it: a parent, a sister, a renamed company.
    expect(buyerNamedAsAnotherCompany({ name: 'Bygg Fastigheter AB' }, { name: 'Bygg Utveckling AB', orgNumber: null })).toBe(false)
  })

  it('never reads a person, an account label, a name without a company form, or a buyer with a number', () => {
    expect(buyerNamedAsAnotherCompany({ name: 'Anna Andersson' }, identity)).toBe(false)
    expect(buyerNamedAsAnotherCompany({ name: "someone's Organization" }, identity)).toBe(false)
    expect(buyerNamedAsAnotherCompany({ name: 'Solgläntan Bygg' }, identity)).toBe(false)
    // A number decides on its own (markBuyerElsewhere): the name is not read then.
    expect(buyerNamedAsAnotherCompany({ name: 'Solgläntan Bygg AB', orgNumber: '5560000001' }, identity)).toBe(false)
    expect(buyerNamedAsAnotherCompany({ name: 'Solgläntan Bygg AB', vatNumber: 'SE556000000101' }, identity)).toBe(false)
    expect(buyerNamedAsAnotherCompany(null, identity)).toBe(false)
  })

  it('reads nothing while the company has no name of its own to compare with', () => {
    expect(buyerNamedAsAnotherCompany({ name: 'Solgläntan Bygg AB' }, { name: null, orgNumber: '556000-0001' })).toBe(false)
    expect(buyerNamedAsAnotherCompany({ name: 'Solgläntan Bygg AB' }, { name: 'IX', orgNumber: '556000-0001' })).toBe(false)
  })
})

describe('takeOutPrivatePurchase', () => {
  it('takes out what the model reads as plainly private, as the system, and shows it fields only', async () => {
    expect(await takeOutPrivatePurchase(setup(item()), COMPANY, ITEM, log)).toEqual({ reason: 'Pendlarbiljett' })
    expect(runWithActor).toHaveBeenCalledWith({ type: 'system', label: INBOX_PRIVATE_ACTOR_LABEL }, expect.any(Function))
    expect(deleteInboxItem).toHaveBeenCalledWith(expect.objectContaining({ companyId: COMPANY, userId: USER }), ITEM, {
      because: { id: 'private_purchase', result: 'pass', detail: null },
    })
    const request = generateStructured.mock.calls[0][0]
    expect(request.meter).toEqual({ feature: 'mailbox_private_check', companyId: COMPANY })
    const prompt = JSON.parse(request.prompt)
    expect(prompt.company).toEqual({ name: 'Exempelbolaget AB', legalForm: 'aktiebolag' })
    expect(prompt.suppliers).toEqual(['Molnleverantören Inc'])
    expect(prompt.document).toMatchObject({ supplier: 'Påhittad Trafik AB', lines: ['Enkelbiljett zon A'], total: 38 })
  })

  it('leaves what the model reads as the business, or is not sure of, or could not answer', async () => {
    for (const answer of [{ value: { verdict: 'business', reason: null } }, { value: { verdict: 'unsure', reason: null } }, { value: { nonsense: true } }]) {
      generateStructured.mockResolvedValueOnce(answer)
      expect(await takeOutPrivatePurchase(setup(item()), COMPANY, ITEM, log)).toBeNull()
    }
    generateStructured.mockRejectedValueOnce(new Error('provider down'))
    expect(await takeOutPrivatePurchase(setup(item()), COMPANY, ITEM, log)).toBeNull()
    expect(deleteInboxItem).not.toHaveBeenCalled()
  })

  it('never asks about what says it is the company’s: its buyer, its card, a supplier it books', async () => {
    const buyer = item({}, { buyer: { name: 'Någon', orgNumber: '5560000001', vatNumber: null } })
    expect(await takeOutPrivatePurchase(setup(buyer), COMPANY, ITEM, log)).toBeNull()

    vi.mocked(readKnownCards).mockResolvedValueOnce(new Set(['3667']))
    const card = item({}, { payment: { method: 'card', cardLast4: '3667' } })
    expect(await takeOutPrivatePurchase(setup(card), COMPANY, ITEM, log)).toBeNull()

    expect(await takeOutPrivatePurchase(setup(item({ matched_supplier_id: 's-1' })), COMPANY, ITEM, log)).toBeNull()
    expect(await takeOutPrivatePurchase(setup(item(), [{ id: 'booked-1' }]), COMPANY, ITEM, log)).toBeNull()
    expect(generateStructured).not.toHaveBeenCalled()
  })

  it('never looks at a mailbox at the company’s own domain, the intake address or an item taken already', async () => {
    expect(await takeOutPrivatePurchase(setup(item({ channel_context: { intake_source: 'mailbox', mail_mailbox: 'ekonomi@foretaget.example' } })), COMPANY, ITEM, log)).toBeNull()
    expect(await takeOutPrivatePurchase(setup(item({ channel_context: null })), COMPANY, ITEM, log)).toBeNull()
    expect(await takeOutPrivatePurchase(setup(item({ created_journal_entry_id: 'je-1' })), COMPANY, ITEM, log)).toBeNull()
    expect(generateStructured).not.toHaveBeenCalled()
    expect(deleteInboxItem).not.toHaveBeenCalled()
  })
})
