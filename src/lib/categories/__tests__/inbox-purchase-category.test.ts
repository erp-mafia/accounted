import { beforeEach, describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createQueuedMockSupabase } from '@/tests/helpers'
import {
  InboxPurchaseCategorySchema,
  personWordsOn,
  readPurchaseCategoryOverride,
  resolveInboxPurchaseCategories,
  resolveInboxPurchaseCategoryChoices,
  templatePurchaseAccount,
} from '../inbox-purchase-category'

const mock = createQueuedMockSupabase()
const supabase = mock.supabase as unknown as SupabaseClient
const COMPANY = 'company-1'

beforeEach(() => mock.reset())

function template(overrides: Record<string, unknown> = {}) {
  return {
    counterparty_name: 'telia company',
    counterparty_aliases: [],
    debit_account: '6212',
    credit_account: '1930',
    line_pattern: null,
    occurrence_count: 12,
    corrections: 0,
    source: 'auto_learned',
    ...overrides,
  }
}

function reading(overrides: Record<string, unknown> = {}) {
  return {
    documentKind: 'supplier_invoice',
    supplier: { name: 'Telia Company AB' },
    invoice: { currency: 'SEK' },
    lineItems: [],
    totals: { total: 499 },
    ...overrides,
  }
}


describe('personWordsOn', () => {
  it('reads the caption, the note and the typed answers the chat kept, nothing else', () => {
    expect(personWordsOn({ channel: 'whatsapp', caption: ' Sen middag ' })).toBe('Sen middag')
    expect(personWordsOn({ user_note: 'Till kontoret', context_answer: { raw_answer: 'fika', answered_at: 'x' } })).toBe('Till kontoret\nfika')
    expect(personWordsOn({ representation: { raw_answer: 'Anna, kund', participants: [] } })).toBe('Anna, kund')
    expect(personWordsOn({ channel: 'mail_hunt', mail_subject: 'Kvitto', mail_from: 'shop@example.com' })).toBeNull()
    expect(personWordsOn({ caption: '  ' })).toBeNull()
    expect(personWordsOn(null)).toBeNull()
    expect(personWordsOn('caption')).toBeNull()
  })
})
describe('readPurchaseCategoryOverride', () => {
  it('reads a person\'s choice of a known code, and nothing else', () => {
    expect(readPurchaseCategoryOverride({ purchaseCategory: { code: 'expense.equipment.hardware', source: 'person', set_at: 'x' } })).toBe(
      'expense.equipment.hardware',
    )
    expect(readPurchaseCategoryOverride({ purchaseCategory: { code: 'expense.equipment.hardware', source: 'model' } })).toBeNull()
    expect(readPurchaseCategoryOverride({ purchaseCategory: { code: 'nope', source: 'person' } })).toBeNull()
    expect(readPurchaseCategoryOverride({ purchaseCategory: 'expense.equipment.hardware' })).toBeNull()
    expect(readPurchaseCategoryOverride(null)).toBeNull()
  })
})

describe('templatePurchaseAccount', () => {
  it('takes the cost side of a single-line purchase template', () => {
    expect(templatePurchaseAccount({ debit_account: '6212', credit_account: '1930', line_pattern: null })).toBe('6212')
  })

  it('has no purchase account for an income or transfer template', () => {
    expect(templatePurchaseAccount({ debit_account: '1930', credit_account: '3001', line_pattern: null })).toBeNull()
    expect(templatePurchaseAccount({ debit_account: '1930', credit_account: '1940', line_pattern: null })).toBeNull()
  })

  it('takes the largest cost line of a pattern, the reverse-charge basis pair set aside', () => {
    expect(
      templatePurchaseAccount({
        debit_account: '5420',
        credit_account: '1930',
        line_pattern: [
          { account: '5420', type: 'business', side: 'debit', ratio: 1 },
          { account: '4535', type: 'business', side: 'debit', ratio: 1 },
          { account: '4598', type: 'business', side: 'credit', ratio: 1 },
          { account: '2645', type: 'vat', side: 'debit', vat_rate: 0.25 },
          { account: '2614', type: 'vat', side: 'credit', vat_rate: 0.25 },
        ],
      }),
    ).toBe('5420')
    expect(
      templatePurchaseAccount({
        debit_account: '6110',
        credit_account: '1930',
        line_pattern: [
          { account: '6110', type: 'business', side: 'debit', ratio: 0.3 },
          { account: '5410', type: 'business', side: 'debit', ratio: 0.7 },
          { account: '2641', type: 'vat', side: 'debit', vat_rate: 0.25 },
        ],
      }),
    ).toBe('5410')
  })

  it('refuses a pattern whose cost lines tie', () => {
    expect(
      templatePurchaseAccount({
        debit_account: '6110',
        credit_account: '1930',
        line_pattern: [
          { account: '6110', type: 'business', side: 'debit', ratio: 0.5 },
          { account: '5410', type: 'business', side: 'debit', ratio: 0.5 },
        ],
      }),
    ).toBeNull()
  })
})

describe('resolveInboxPurchaseCategories', () => {
  it('answers a person\'s choice without reading anything', async () => {
    const out = await resolveInboxPurchaseCategories(supabase, COMPANY, [
      { id: 'a', extracted_data: reading({ purchaseCategory: { code: 'expense.equipment.furniture', source: 'person', set_at: 'x' } }) },
    ])
    expect(out.get('a')).toEqual({ code: 'expense.equipment.furniture', source: 'person', level: 'Ditt val', version: 'pc-2026-10' })
    expect(mock.calls).toHaveLength(0)
  })

  it('answers null for an item without a reading', async () => {
    const out = await resolveInboxPurchaseCategories(supabase, COMPANY, [{ id: 'a', extracted_data: null }])
    expect(out.get('a')).toBeNull()
    expect(mock.calls).toHaveLength(0)
  })

  it('reads the counterparty\'s history by its normalized name: Stark', async () => {
    mock.enqueue({ data: [template()] })
    mock.enqueue({ data: [] })
    const out = await resolveInboxPurchaseCategories(supabase, COMPANY, [{ id: 'a', extracted_data: reading() }])
    expect(out.get('a')).toEqual({ code: 'expense.telecom.mobile', source: 'counterparty', level: 'Stark', version: 'pc-2026-10' })
    expect(InboxPurchaseCategorySchema.parse(out.get('a'))).toEqual(out.get('a'))

    const byName = mock.findCalls('categorization_templates', 'in')
    expect(byName[0]).toEqual(['counterparty_name', ['telia company']])
    expect(mock.findCall('categorization_templates', 'eq')).toEqual(['company_id', COMPANY])
  })

  it('finds a renamed template through its aliases, quoting each element', async () => {
    mock.enqueue({ data: [] })
    mock.enqueue({ data: [template({ counterparty_name: 'mobilen', counterparty_aliases: ['telia company'] })] })
    const out = await resolveInboxPurchaseCategories(supabase, COMPANY, [{ id: 'a', extracted_data: reading() }])
    expect(out.get('a')?.code).toBe('expense.telecom.mobile')
    expect(mock.findCall('categorization_templates', 'overlaps')).toEqual([
      'counterparty_aliases',
      '{"telia company","telia company ab"}',
    ])
  })

  it('counts corrections against the history', async () => {
    mock.enqueue({ data: [template({ occurrence_count: 4, corrections: 2 })] })
    mock.enqueue({ data: [] })
    const out = await resolveInboxPurchaseCategories(supabase, COMPANY, [{ id: 'a', extracted_data: reading() }])
    expect(out.get('a')).toMatchObject({ code: 'expense.telecom.mobile', level: 'Trolig' })
  })

  it('never treats a system default template as history', async () => {
    mock.enqueue({ data: [template({ source: 'sni_default' })] })
    mock.enqueue({ data: [] })
    const out = await resolveInboxPurchaseCategories(supabase, COMPANY, [{ id: 'a', extracted_data: reading() }])
    expect(out.get('a')).toBeNull()
  })

  it('suggests the matched supplier\'s default account when the lines carry none', async () => {
    mock.enqueue({ data: [] })
    mock.enqueue({ data: [] })
    mock.enqueue({ data: [{ id: 'sup-1', default_expense_account: '6530' }] })
    const out = await resolveInboxPurchaseCategories(supabase, COMPANY, [
      { id: 'a', extracted_data: reading({ supplier: { name: 'Byrån AB' } }), matched_supplier_id: 'sup-1' },
    ])
    expect(out.get('a')).toMatchObject({ code: 'expense.professional_services.accounting', source: 'account', level: 'Trolig' })
    expect(mock.findCall('suppliers', 'in')).toEqual(['id', ['sup-1']])
  })

  it('takes the lines\' own account suggestion over the supplier\'s default account when they agree on one', async () => {
    mock.enqueue({ data: [{ id: 'sup-1', default_expense_account: '5410', default_purchase_category: null }] })
    const out = await resolveInboxPurchaseCategories(supabase, COMPANY, [
      {
        id: 'a',
        extracted_data: reading({
          supplier: { name: null },
          lineItems: [
            { description: 'Del 1', lineTotal: 100, accountSuggestion: '6530' },
            { description: 'Del 2', lineTotal: 50, accountSuggestion: '6530' },
          ],
        }),
        matched_supplier_id: 'sup-1',
      },
    ])
    expect(out.get('a')).toMatchObject({ code: 'expense.professional_services.accounting', source: 'account' })
    // The supplier is read only for its instruction; no template is looked up without a name.
    expect(mock.findCall('categorization_templates', 'select')).toBeUndefined()
  })

  it('proposes the supplier\'s instruction as Ditt val over the learned history', async () => {
    mock.enqueue({ data: [template()] })
    mock.enqueue({ data: [] })
    mock.enqueue({ data: [{ id: 'sup-1', default_expense_account: '6212', default_purchase_category: 'expense.telecom.internet' }] })
    const out = await resolveInboxPurchaseCategories(supabase, COMPANY, [
      { id: 'a', extracted_data: reading(), matched_supplier_id: 'sup-1' },
    ])
    expect(out.get('a')).toEqual({ code: 'expense.telecom.internet', source: 'instruction', level: 'Ditt val', version: 'pc-2026-10' })
    expect(InboxPurchaseCategorySchema.parse(out.get('a'))).toEqual(out.get('a'))
    expect(mock.findCall('suppliers', 'select')?.[0]).toBe('id, default_expense_account, default_purchase_category')
    expect(mock.findCalls('suppliers', 'eq')).toContainEqual(['company_id', COMPANY])
  })

  it('a caption or note the person sent with the item outranks the supplier\'s instruction: no proposal (crm#1533)', async () => {
    mock.enqueue({ data: [template()] })
    mock.enqueue({ data: [] })
    mock.enqueue({ data: [{ id: 'sup-1', default_expense_account: '6212', default_purchase_category: 'expense.telecom.internet' }] })
    const out = await resolveInboxPurchaseCategories(supabase, COMPANY, [
      { id: 'a', extracted_data: reading(), matched_supplier_id: 'sup-1', channel_context: { channel: 'whatsapp', caption: 'Till kontoret' } },
    ])
    expect(out.get('a')).toBeNull()
  })

  it('never lets the instruction override a person\'s choice on a single item, and reads nothing for it', async () => {
    const out = await resolveInboxPurchaseCategories(supabase, COMPANY, [
      {
        id: 'a',
        extracted_data: reading({ purchaseCategory: { code: 'expense.equipment.hardware', source: 'person', set_at: 'x' } }),
        matched_supplier_id: 'sup-1',
      },
    ])
    expect(out.get('a')).toMatchObject({ code: 'expense.equipment.hardware', source: 'person', level: 'Ditt val' })
    expect(mock.calls).toHaveLength(0)
  })

  it('applies the instruction to an item that has no reading yet, and ignores a code it does not know', async () => {
    mock.enqueue({
      data: [
        { id: 'sup-1', default_expense_account: null, default_purchase_category: 'expense.equipment.tools' },
        { id: 'sup-2', default_expense_account: null, default_purchase_category: 'gone.code' },
      ],
    })
    const out = await resolveInboxPurchaseCategories(supabase, COMPANY, [
      { id: 'a', extracted_data: null, matched_supplier_id: 'sup-1' },
      { id: 'b', extracted_data: null, matched_supplier_id: 'sup-2' },
    ])
    expect(out.get('a')).toMatchObject({ code: 'expense.equipment.tools', source: 'instruction', level: 'Ditt val' })
    expect(out.get('b')).toBeNull()
  })

  it('keeps the instruction when the history cannot be read', async () => {
    mock.enqueue({ data: null, error: { message: 'statement timeout' } })
    mock.enqueue({ data: [] })
    mock.enqueue({ data: [{ id: 'sup-1', default_expense_account: null, default_purchase_category: 'expense.telecom.internet' }] })
    const out = await resolveInboxPurchaseCategories(supabase, COMPANY, [
      { id: 'a', extracted_data: reading(), matched_supplier_id: 'sup-1' },
    ])
    expect(out.get('a')).toMatchObject({ code: 'expense.telecom.internet', source: 'instruction' })
  })

  it('falls back to the learned proposal when the supplier cannot be read', async () => {
    mock.enqueue({ data: [template()] })
    mock.enqueue({ data: [] })
    mock.enqueue({ data: null, error: { message: 'boom' } })
    const out = await resolveInboxPurchaseCategories(supabase, COMPANY, [
      { id: 'a', extracted_data: reading(), matched_supplier_id: 'sup-1' },
    ])
    expect(out.get('a')).toMatchObject({ code: 'expense.telecom.mobile', source: 'counterparty' })
  })

  it('falls back to the reading alone when the history cannot be read', async () => {
    mock.enqueue({ data: null, error: { message: 'statement timeout' } })
    mock.enqueue({ data: [] })
    const out = await resolveInboxPurchaseCategories(supabase, COMPANY, [
      { id: 'a', extracted_data: reading({ documentKind: 'receipt', merchantCategory: 'taxi', supplier: { name: 'Taxi Kurir' } }) },
    ])
    expect(out.get('a')).toMatchObject({ code: 'expense.travel.taxi', source: 'merchant_category' })
  })

  it('reads a whole page in one round of queries', async () => {
    mock.enqueue({ data: [template()] })
    mock.enqueue({ data: [] })
    const out = await resolveInboxPurchaseCategories(supabase, COMPANY, [
      { id: 'a', extracted_data: reading() },
      { id: 'b', extracted_data: reading({ supplier: { name: 'Telia Company AB' } }) },
      { id: 'c', extracted_data: reading({ supplier: { name: 'Okänd' }, lineItems: [{ description: 'Kontorsstol', lineTotal: 1 }] }) },
    ])
    expect(out.get('a')?.code).toBe('expense.telecom.mobile')
    expect(out.get('b')?.code).toBe('expense.telecom.mobile')
    expect(out.get('c')).toMatchObject({ code: 'expense.equipment.furniture', source: 'lines' })
    expect(mock.calls.filter((c) => c.method === 'select')).toHaveLength(2)
  })
})

describe('resolveInboxPurchaseCategories: as last time', () => {
  const train = 'expense.travel.train'
  const ticket = (overrides: Record<string, unknown> = {}) =>
    reading({
      documentKind: 'receipt',
      merchantCategory: 'other',
      supplier: { name: 'Exempeltrafiken AB' },
      invoice: { invoiceDate: '2026-05-20', currency: 'SEK' },
      lineItems: [{ description: 'Zon 1, 60 min, vuxen', lineTotal: 40 }],
      totals: { total: 40, vatAmount: 2.26 },
      ...overrides,
    })
  /** An item booked on a day of May 2026, with the person's choice when it has one. */
  const booked = (
    day: number,
    { name = 'Exempeltrafiken AB', code = null, via = 'dashboard', status = 'posted', account = '5810', also = [], invoice = false }: {
      name?: string
      code?: string | null
      via?: string
      status?: string
      account?: string
      also?: string[]
      invoice?: boolean
    } = {},
  ) => ({
    id: `${name}-${day}`,
    supplier_name: name,
    purchaseCategory: code ? { code, source: 'person', set_at: '2026-05-01T08:00:00.000Z', set_via: via } : null,
    entry: invoice ? null : {
      status,
      created_at: `2026-05-${String(day).padStart(2, '0')}T08:00:00.000Z`,
      lines: [
        ...[account, ...also, '2641'].map((account_number) => ({ account_number, debit_amount: 10 })),
        ...['3740', '1930'].map((account_number) => ({ account_number, debit_amount: 0 })),
      ],
    },
    invoice: invoice ? { created_at: `2026-05-${String(day).padStart(2, '0')}T08:00:00.000Z` } : null,
  })
  const resolve = async (earlier: unknown[], extracted: Record<string, unknown> = ticket()) => {
    mock.enqueue({ data: [] })
    mock.enqueue({ data: [] })
    mock.enqueue({ data: earlier })
    return (await resolveInboxPurchaseCategories(supabase, COMPANY, [{ id: 'a', extracted_data: extracted }])).get('a') ?? null
  }

  it('proposes the category the person chose on the supplier\'s latest booked item, by when it was booked', async () => {
    const proposal = await resolve([
      booked(9, { name: 'Annan Resa AB', code: 'expense.travel.flight' }),
      booked(2, { code: 'expense.travel.taxi' }),
      booked(8, { name: 'EXEMPELTRAFIKEN', code: train }),
    ])
    expect(proposal).toEqual({ code: train, source: 'counterparty', level: 'Trolig', version: 'pc-2026-10' })
    expect(InboxPurchaseCategorySchema.parse(proposal)).toEqual(proposal)

    // The company's own booked items, and nothing else.
    expect(mock.findCalls('invoice_inbox_items', 'eq')).toEqual([['company_id', COMPANY]])
    expect(mock.findCall('invoice_inbox_items', 'or')).toEqual(['created_journal_entry_id.not.is.null,created_supplier_invoice_id.not.is.null'])
  })

  it('keeps the choice standing through later items booked as proposed', async () => {
    expect((await resolve([booked(3, { code: train }), booked(5), booked(7)]))?.code).toBe(train)
  })

  it('asks when the books no longer say what the person chose', async () => {
    // Reversed; booked on another account in the editor; a later item booked elsewhere; never a person's.
    expect(await resolve([booked(3, { code: train }), booked(7, { code: train, status: 'reversed' })])).toBeNull()
    expect(await resolve([booked(3, { code: train, account: '6990' })])).toBeNull()
    expect(await resolve([booked(3, { code: train }), booked(7, { account: '6990' })])).toBeNull()
    expect(await resolve([booked(3, { code: train, via: 'api' })])).toBeNull()
    expect(await resolve([])).toBeNull()
  })

  it('asks when a later item leaves doubt: split with something else or private, chosen by an API key, or registered as an invoice', async () => {
    const chosen = booked(3, { code: train })
    expect(await resolve([chosen, booked(7, { also: ['6990'] })])).toBeNull()
    expect(await resolve([booked(3, { code: train, also: ['6110'] })])).toBeNull()
    expect(await resolve([booked(3, { code: train, also: ['2893'] })])).toBeNull()
    expect(await resolve([chosen, booked(7, { code: 'expense.travel.flight', via: 'api' })])).toBeNull()
    expect(await resolve([chosen, booked(7, { invoice: true })])).toBeNull()
    // By when it was registered, not where it stands in the answer (an old arrival, registered last).
    expect(await resolve([chosen, booked(1), booked(7, { invoice: true, code: 'expense.travel.flight' })])).toBeNull()
    expect((await resolve([booked(2, { invoice: true }), chosen]))?.code).toBe(train)
  })

  it('asks where the one-click plan would settle what a person should (repeatsLastCategory), and offers the choice first', async () => {
    const refreshments = 'expense.personnel.refreshments'
    expect(await resolve([booked(3, { code: refreshments, account: '7690' })])).toBeNull()
    mock.enqueue({ data: [] })
    mock.enqueue({ data: [] })
    mock.enqueue({ data: [booked(3, { code: refreshments, account: '7690' })] })
    const { proposal, alternatives } = await resolveInboxPurchaseCategoryChoices(supabase, COMPANY, { id: 'a', extracted_data: ticket() })
    expect(proposal).toBeNull()
    expect(alternatives[0]).toEqual({ code: refreshments, source: 'counterparty' })
  })

  it('asks where the seller is abroad, the amount is the size of an asset, or no total was read', async () => {
    const earlier = [booked(3, { code: train })]
    expect((await resolve(earlier))?.code).toBe(train)
    expect(await resolve(earlier, ticket({ supplier: { name: 'Exempeltrafiken AB', vatNumber: 'DE123456789' } }))).toBeNull()
    expect(await resolve(earlier, ticket({ supplier: { name: 'Exempeltrafiken AB', address: '1 Example Street, Dublin, Ireland' } }))).toBeNull()
    expect(await resolve(earlier, ticket({ invoice: { invoiceDate: '2026-05-20', currency: 'EUR' } }))).toBeNull()
    expect(await resolve(earlier, ticket({ totals: { total: 64000, vatAmount: 12800 } }))).toBeNull()
    expect(await resolve(earlier, ticket({ totals: { total: null, vatAmount: 2.26 } }))).toBeNull()
  })

  it('reads the earlier items once for a page, and only when an item has no category', async () => {
    mock.enqueue({ data: [template()] })
    mock.enqueue({ data: [] })
    mock.enqueue({ data: [booked(3, { code: train })] })
    const out = await resolveInboxPurchaseCategories(supabase, COMPANY, [
      { id: 'a', extracted_data: reading() },
      { id: 'b', extracted_data: ticket() },
      { id: 'c', extracted_data: ticket({ supplier: { name: 'Annan Resa AB' } }) },
    ])
    expect(out.get('a')?.code).toBe('expense.telecom.mobile')
    expect(out.get('b')?.code).toBe(train)
    expect(out.get('c')).toBeNull()
    expect(mock.findCalls('invoice_inbox_items', 'select')).toHaveLength(1)
  })

  it('asks, and never fails the read, when any of the evidence cannot be read', async () => {
    const page = [{ id: 'a', extracted_data: ticket() }]
    const timeout = { message: 'statement timeout' }
    // The earlier items themselves.
    mock.enqueue({ data: [] })
    mock.enqueue({ data: [] })
    mock.enqueue({ data: [booked(3, { code: train })], error: timeout })
    expect((await resolveInboxPurchaseCategories(supabase, COMPANY, page)).get('a')).toBeNull()
    expect(mock.findCalls('invoice_inbox_items', 'select')).toHaveLength(1)
    // The booked history, which might have said another account: the earlier items are not even read.
    mock.enqueue({ data: null, error: timeout })
    mock.enqueue({ data: [] })
    expect((await resolveInboxPurchaseCategories(supabase, COMPANY, page)).get('a')).toBeNull()
    expect(mock.findCalls('invoice_inbox_items', 'select')).toHaveLength(1)
  })

  it('offers last time\'s choice in the picker under another choice on this item', async () => {
    mock.enqueue({ data: [] })
    mock.enqueue({ data: [] })
    mock.enqueue({ data: [booked(3, { code: train })] })
    const own = { purchaseCategory: { code: 'expense.travel.taxi', source: 'person', set_at: '2026-05-20T08:00:00.000Z', set_via: 'dashboard' } }
    const { proposal, alternatives } = await resolveInboxPurchaseCategoryChoices(supabase, COMPANY, { id: 'a', extracted_data: ticket(own) })
    expect(proposal?.code).toBe('expense.travel.taxi')
    expect(alternatives[0]).toEqual({ code: train, source: 'counterparty' })
  })
})

describe('resolveInboxPurchaseCategoryChoices', () => {
  it('reads the evidence under a person\'s choice and offers what the history alone says', async () => {
    mock.enqueue({ data: [template()] })
    mock.enqueue({ data: [] })
    const out = await resolveInboxPurchaseCategoryChoices(supabase, COMPANY, {
      id: 'a',
      extracted_data: reading({ purchaseCategory: { code: 'expense.equipment.furniture', source: 'person', set_at: 'x' } }),
    })
    expect(out.proposal).toEqual({ code: 'expense.equipment.furniture', source: 'person', level: 'Ditt val', version: 'pc-2026-10' })
    expect(out.alternatives).toEqual([{ code: 'expense.telecom.mobile', source: 'counterparty' }])
    expect(mock.findCalls('categorization_templates', 'in')[0]).toEqual(['counterparty_name', ['telia company']])
  })

  it('offers the supplier\'s instruction under a choice on the item', async () => {
    mock.enqueue({ data: [template()] })
    mock.enqueue({ data: [] })
    mock.enqueue({ data: [{ id: 'sup-1', default_expense_account: null, default_purchase_category: 'expense.telecom.internet' }] })
    const out = await resolveInboxPurchaseCategoryChoices(supabase, COMPANY, {
      id: 'a',
      extracted_data: reading({ purchaseCategory: { code: 'expense.equipment.furniture', source: 'person', set_at: 'x' } }),
      matched_supplier_id: 'sup-1',
    })
    expect(out.proposal).toMatchObject({ code: 'expense.equipment.furniture', source: 'person' })
    expect(out.alternatives).toEqual([
      { code: 'expense.telecom.internet', source: 'instruction' },
      { code: 'expense.telecom.mobile', source: 'counterparty' },
    ])
  })

  it('offers the categories of a shared booked account where the proposal stays null', async () => {
    mock.enqueue({ data: [template({ counterparty_name: 'clas ohlson', debit_account: '5410' })] })
    mock.enqueue({ data: [] })
    const out = await resolveInboxPurchaseCategoryChoices(supabase, COMPANY, {
      id: 'a',
      extracted_data: reading({ supplier: { name: 'Clas Ohlson' } }),
    })
    expect(out.proposal).toBeNull()
    expect(out.alternatives.map((a) => a.code)).toEqual([
      'expense.equipment.hardware',
      'expense.equipment.furniture',
      'expense.equipment.tools',
    ])
  })

  it('falls back to the reading alone when the history cannot be read', async () => {
    mock.enqueue({ data: null, error: { message: 'statement timeout' } })
    mock.enqueue({ data: [] })
    const out = await resolveInboxPurchaseCategoryChoices(supabase, COMPANY, {
      id: 'a',
      extracted_data: reading({ documentKind: 'receipt', merchantCategory: 'restaurant', supplier: { name: 'Bistro Norr' } }),
    })
    expect(out.proposal).toBeNull()
    expect(out.alternatives.map((a) => a.source)).toEqual(['merchant_category', 'merchant_category', 'merchant_category'])
  })

  it('answers nothing for an item with nothing to go on, reading nothing', async () => {
    const out = await resolveInboxPurchaseCategoryChoices(supabase, COMPANY, { id: 'a', extracted_data: null })
    expect(out).toEqual({ proposal: null, alternatives: [] })
    expect(mock.calls).toHaveLength(0)
  })
})
