import { describe, expect, it } from 'vitest'
import {
  completeAffarContext,
  type AffarBankRow,
  type AffarContextCore,
  type AffarDocument,
  type AffarState,
} from '@/lib/operations/affar-context'
import { KNOWN_FACTS_SHOWN, whatWeKnow, type ItemShows } from '../what-we-know'

const TX = '6f1c2a40-0000-4000-8000-0000000000b1'
const ITEM = '6f1c2a40-0000-4000-8000-0000000000a1'

const BANK: AffarBankRow = {
  transaction_id: TX,
  date: '2026-11-03',
  amount: -1250,
  currency: 'SEK',
  amount_sek: -1250,
  exchange_rate: null,
  bank_text: 'KORTKOP 261103 NORDISK KONTOR',
  description: 'Nordisk Kontor',
  merchant_name: null,
  reference: null,
  counterparty_account: null,
  cash_account_id: null,
  is_ignored: false,
  is_business: null,
}

function doc(over: Partial<AffarDocument> = {}): AffarDocument {
  return {
    document_id: 'doc-1',
    inbox_item_id: ITEM,
    role: 'anchor',
    kind: 'receipt',
    file_name: 'kvitto.pdf',
    read: true,
    seller: { name: 'Nordisk Kontorsservice AB', country: 'SE', region: 'se', org_number: null, vat_number: null, address: null, iban: null },
    merchant_category: null,
    document_date: '2026-11-02',
    due_date: null,
    invoice_number: null,
    ocr: null,
    currency: 'SEK',
    total: 1250,
    vat_amount: 250,
    vat_rates: [],
    payment_method: 'card',
    card_last4: null,
    lines: [],
    source: { door: 'mailbox', arrived_at: '2026-11-02T08:00:00Z', mail: { sender: 'kvitto@nordisk.example', subject: null, received_at: '2026-11-02T07:59:00Z' } },
    bank_match: null,
    ...over,
  }
}

function state(over: Partial<AffarState> = {}): AffarState {
  return {
    booked: false,
    set_aside: null,
    undecided: [],
    left_out: [],
    verifikat: [],
    linked_documents: 0,
    own_transfer: null,
    supplier_invoice: null,
    customer_invoice: null,
    inkorg: null,
    to_book: null,
    ...over,
  }
}

function bundle(over: Partial<AffarContextCore> = {}) {
  return completeAffarContext({
    anchor: { inbox_item_id: ITEM },
    date: '2026-11-03',
    counterparty: 'Nordisk Kontorsservice AB',
    transaction_id: null,
    inbox_item_ids: [ITEM],
    evidence: { status: 'ok', bank_row: null, documents: [doc()] },
    company: { status: 'ok', entity_type: 'aktiebolag', legal_form: 'Aktiebolag', vat_registered: true, moms_period: 'quarterly', accounting_method: 'accrual', accounting_framework: 'K2' },
    period: { status: 'ok', fiscal_year: null, verdict: { status: 'open', lock_date: null, layer: null, lookup_failed: false } },
    how_you_book: { status: 'ok', as_last_time: null, earlier: [] },
    saved_facts: { status: 'ok', saved_account: null, facts: [] },
    why: { status: 'ok', questions: [] },
    state: {
      status: 'ok',
      ...state({ inkorg: { inbox_item_id: ITEM, stage: 'needs_action', question: 'book_purchase', actions: ['book'], quiet_actions: [] } }),
    },
    left_out: [],
    ...over,
  })
}

const DOCUMENT: ItemShows = { view: 'document', question: 'book_purchase', bankRowShown: false }
const PURCHASE: ItemShows = { view: 'purchase', bankRowShown: true }

/** A purchase under Saknar underlag: an open bank row Att bokföra shows without underlag. */
function purchase(over: Partial<AffarContextCore> = {}, stateOver: Partial<AffarState> = {}) {
  return bundle({
    anchor: { transaction_id: TX },
    transaction_id: TX,
    inbox_item_ids: [],
    evidence: { status: 'ok', bank_row: BANK, documents: [] },
    state: { status: 'ok', ...state({ to_book: { transaction_id: TX, underlag: 'missing', suggestion: null, door: 'screen' }, ...stateOver }) },
    ...over,
  })
}

describe('whatWeKnow', () => {
  it('is nothing when the bundle adds nothing to what the item shows', () => {
    expect(whatWeKnow(bundle(), DOCUMENT)).toBeNull()
  })

  it('says how the counterparty was booked before and what the company saved about it, as someone wrote it', () => {
    const known = whatWeKnow(
      bundle({
        how_you_book: { status: 'ok', as_last_time: { account: '5410', vat_treatment: null, seen_count: 6 }, earlier: [] },
        saved_facts: {
          status: 'ok',
          saved_account: null,
          facts: ['Kontorsmaterial till Malmö.', '  ', 'Två', 'Tre', 'Fyra'].map((content, i) => ({ fact_id: `f-${i}`, content })),
        },
      }),
      DOCUMENT,
    )
    expect(known?.rows).toEqual([
      { kind: 'as_last_time', account: '5410', seen_count: 6 },
      { kind: 'facts', texts: ['Kontorsmaterial till Malmö.', 'Två', 'Tre'] },
    ])
    expect(known?.rows[1]).toMatchObject({ texts: { length: KNOWN_FACTS_SHOWN } })
    expect(known?.missing).toEqual([])
  })

  it("leaves out the item's own document, and the bank row where the item shows it", () => {
    const ctx = bundle({ transaction_id: TX, evidence: { status: 'ok', bank_row: BANK, documents: [doc()] } })
    expect(whatWeKnow(ctx, { ...DOCUMENT, bankRowShown: true })).toBeNull()
    expect(whatWeKnow(ctx, DOCUMENT)?.rows).toEqual([
      { kind: 'bank_row', date: '2026-11-03', amount: -1250, currency: 'SEK', text: 'KORTKOP 261103 NORDISK KONTOR' },
    ])
  })

  it('says where every other document came from: the door, the sender and the day, else its own date', () => {
    const known = whatWeKnow(
      bundle({
        evidence: {
          status: 'ok',
          bank_row: null,
          documents: [
            doc(),
            doc({ role: 'on_verifikat', inbox_item_id: null, source: null, kind: 'supplier_invoice', document_date: '2026-10-30' }),
            doc({ role: 'proposed', source: { door: 'upload', arrived_at: '2026-11-04T10:00:00Z', mail: null } }),
          ],
        },
      }),
      DOCUMENT,
    )
    expect(known?.rows).toEqual([
      { kind: 'document', role: 'on_verifikat', doc_kind: 'supplier_invoice', seller: 'Nordisk Kontorsservice AB', door: null, sender: null, date: '2026-10-30' },
      { kind: 'document', role: 'proposed', doc_kind: 'receipt', seller: 'Nordisk Kontorsservice AB', door: 'upload', sender: null, date: '2026-11-04T10:00:00Z' },
    ])
  })

  it('shows for a missing piece the page does not ask about (the purpose of a restaurant bill)', () => {
    const ctx = bundle({ evidence: { status: 'ok', bank_row: null, documents: [doc({ merchant_category: 'restaurant' })] } })
    expect(ctx.missing).toEqual(['purpose'])
    expect(whatWeKnow(ctx, DOCUMENT)).toEqual({ rows: [], missing: ['purpose'] })
  })

  it('stays away when the only gap is the one the item asks about', () => {
    const whoPaid = bundle({
      state: { status: 'ok', ...state({ inkorg: { inbox_item_id: ITEM, stage: 'needs_action', question: 'who_paid', actions: ['match_purchase'], quiet_actions: [] } }) },
    })
    expect(whoPaid.missing).toEqual(['bank_row'])
    expect(whatWeKnow(whoPaid, { ...DOCUMENT, question: 'who_paid' })).toBeNull()

    const missingUnderlag = purchase()
    expect(missingUnderlag.missing).toEqual(['document'])
    expect(whatWeKnow(missingUnderlag, PURCHASE)).toBeNull()
  })

  it('never repeats in its line a gap the page asks about, also when the section shows', () => {
    const known = whatWeKnow(
      purchase({ how_you_book: { status: 'ok', as_last_time: { account: '5410', vat_treatment: null, seen_count: 6 }, earlier: [] } }),
      PURCHASE,
    )
    expect(known).toEqual({ rows: [{ kind: 'as_last_time', account: '5410', seen_count: 6 }], missing: [] })

    // The bundle an AI reads keeps every piece; the person's line drops what the page asks.
    const all = { ...bundle(), missing: ['document', 'bank_row', 'payment', 'approval', 'purpose'] as const }
    const line = (shows: ItemShows) => whatWeKnow({ ...all, missing: [...all.missing] }, shows)?.missing
    expect(line(DOCUMENT)).toEqual(['document', 'bank_row', 'payment', 'purpose'])
    expect(line({ ...DOCUMENT, question: 'already_paid' })).toEqual(['document', 'bank_row', 'payment', 'purpose'])
    expect(line({ ...DOCUMENT, question: 'no_file' })).toEqual(['bank_row', 'payment', 'purpose'])
    expect(line({ ...DOCUMENT, question: 'underlag_off_entry' })).toEqual(['bank_row', 'payment', 'purpose'])
    expect(line({ ...DOCUMENT, question: 'who_paid' })).toEqual(['document', 'payment', 'purpose'])
    expect(line({ ...DOCUMENT, question: 'invoice_paid' })).toEqual(['document', 'bank_row', 'purpose'])
    expect(line(PURCHASE)).toEqual(['bank_row', 'payment', 'purpose'])
  })

  it('never names the approval: the item\'s own answers are that question', () => {
    const waiting = bundle({ state: { status: 'ok', ...state({ inkorg: { inbox_item_id: ITEM, stage: 'needs_action', question: 'already_paid', actions: ['accept_bank_match'], quiet_actions: [] } }) } })
    expect(waiting.missing).toEqual(['approval'])
    expect(whatWeKnow(waiting, { ...DOCUMENT, question: 'already_paid' })).toBeNull()
    const withPrecedent = { ...waiting, how_you_book: { status: 'ok' as const, as_last_time: { account: '5410', vat_treatment: null, seen_count: 6 }, earlier: [] } }
    expect(whatWeKnow(withPrecedent, { ...DOCUMENT, question: 'already_paid' })?.missing).toEqual([])
  })

  it('says where the affär stands only where the item does not: an open invoice it pays, a proposal, a transfer, a locked period', () => {
    const known = whatWeKnow(
      purchase(
        { period: { status: 'ok', fiscal_year: null, verdict: { status: 'locked', lock_date: '2026-10-31', layer: 'company_lock_date', lookup_failed: false } } },
        {
          supplier_invoice: { supplier_invoice_id: 'si-1', number: 'F-118', status: 'approved', remaining: 1250, currency: 'SEK', due_date: '2026-11-30', open: true, via: 'proposed' },
          to_book: { transaction_id: TX, underlag: 'missing', suggestion: { kind: 'rot_rut' }, door: 'bank_rows' },
          own_transfer: { transaction_id: 'tx-2', date: '2026-11-03', account: '1940', account_name: 'Sparkonto', way: 'to' },
        },
      ),
      PURCHASE,
    )
    expect(known?.rows).toEqual([
      { kind: 'invoice', side: 'supplier', via: 'proposed', number: 'F-118', remaining: 1250, currency: 'SEK' },
      { kind: 'proposal', suggestion: 'rot_rut' },
      { kind: 'own_transfer', way: 'to', account: '1940', account_name: 'Sparkonto', date: '2026-11-03' },
      { kind: 'period', status: 'locked', lock_date: '2026-10-31' },
    ])
    // The bundle names the approval the proposals wait for; the page's answers ask it.
    expect(known?.missing).toEqual([])
  })

  it('says nothing of an invoice the document itself became, a paid one, a booked affär\'s period or a row set aside', () => {
    const locked = { status: 'ok' as const, fiscal_year: null, verdict: { status: 'closed' as const, lock_date: null, layer: null, lookup_failed: false } }
    const fromDocument = { supplier_invoice_id: 'si-1', number: 'F-1', status: 'approved', remaining: 100, currency: 'SEK', due_date: null, open: true, via: 'document' as const }
    const paid = { invoice_id: 'inv-1', number: '1043', status: 'paid', remaining: 0, currency: 'SEK', open: false, via: 'matched' as const }
    expect(whatWeKnow(bundle({ period: locked, state: { status: 'ok', ...state({ booked: true, supplier_invoice: fromDocument, customer_invoice: paid }) } }), DOCUMENT)).toBeNull()
    expect(whatWeKnow(purchase({ period: locked }, { set_aside: 'private' }), PURCHASE)).toBeNull()
  })

  it('reads a section that could not be read as nothing to say', () => {
    expect(
      whatWeKnow(bundle({ evidence: { status: 'unavailable' }, how_you_book: { status: 'unavailable' }, saved_facts: { status: 'unavailable' }, state: { status: 'unavailable' } }), DOCUMENT),
    ).toBeNull()
  })
})
