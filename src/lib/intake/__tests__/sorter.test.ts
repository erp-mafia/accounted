/**
 * The inflow sorter: the envelope stage answers exactly as the mailbox door's
 * envelope triage did, and the content stage puts each kind of document in
 * its place, with the negatives the design names: a reused invoice number is
 * no exact link, a letter with a bill stays in Inkommande, and a person's own
 * upload stays where the person put it.
 */
import { describe, it, expect } from 'vitest'
import type { MailEnvelope } from '@accounted/connect-contract'
import type { CreditTargetCandidate } from '@/lib/supplier-invoices/credit-target'
import type { RegisteredSupplierInvoice } from '@/lib/supplier-invoices/duplicate-lookup'
import {
  SORT_DESTINATIONS,
  SORT_REASONS,
  declaredKindOf,
  doorContextOf,
  documentRoleOf,
  inboxSawABill,
  leavesForDokument,
  looksLikeReceipt,
  sortEnvelope,
  sortReading,
  type SortableReading,
  type SortFacts,
  type SortReadingInput,
} from '../sorter'

// ---------------------------------------------------------------------------
// The envelope stage against the triage it replaced
// ---------------------------------------------------------------------------

/**
 * The mailbox door's envelope triage as it stood before the sorter
 * (extensions/general/mail/lib/envelope-triage.ts at e90d91a6bb), frozen here
 * word for word as the oracle the sorter's envelope stage must agree with.
 */
const previousTriage = (() => {
  const OBVIOUS_NON_RECEIPT = /\b(nyhetsbrev|newsletter|unsubscribe|prenumerera|kalender|calendar invite|inbjudan)\b/i
  function looksLikeReceiptBefore(subject: string | null, from: string | null): boolean {
    const haystack = `${subject ?? ''} ${from ?? ''}`
    if (OBVIOUS_NON_RECEIPT.test(haystack)) return false
    return true
  }
  const DOCUMENT_WORDS =
    /(faktur|kvitto|kreditnota|orderbekräftelse|bokningsbekräftelse|betalningsbekräftelse|köpbekräftelse|beställningsbekräftelse|din beställning|ditt köp|betalning mottagen|hyresavi|\bräkning|underlag|verifikat|invoice|receipt|credit note|credit memo|order confirmation|booking confirmation|payment confirmation|purchase confirmation|your order|your purchase|payment received|billing statement)/i
  function addressOf(value: string | null): string | null {
    if (!value) return null
    const angled = /<([^<>\s]+@[^<>\s]+)>\s*$/.exec(value)
    const bare = angled ? angled[1] : value.trim()
    return bare.includes('@') && !/\s/.test(bare) ? bare.toLowerCase() : null
  }
  function namesADocument(envelope: Pick<MailEnvelope, 'subject' | 'attachmentNames'>): boolean {
    if (envelope.subject && DOCUMENT_WORDS.test(envelope.subject)) return true
    return envelope.attachmentNames.some((name) => DOCUMENT_WORDS.test(name))
  }
  function isBusinessDocumentMailBefore(envelope: Pick<MailEnvelope, 'from' | 'subject' | 'attachmentNames'>, mailboxAddress: string): boolean {
    const sender = addressOf(envelope.from)
    if (sender !== null && sender === mailboxAddress.trim().toLowerCase()) return false
    if (!looksLikeReceiptBefore(envelope.subject, envelope.from)) return false
    return namesADocument(envelope)
  }
  return { looksLikeReceipt: looksLikeReceiptBefore, isBusinessDocumentMail: isBusinessDocumentMailBefore }
})()

const MAILBOX = 'ekonomi@foretaget.example'

function envelope(over: { from?: string | null; subject?: string | null; attachmentNames?: string[] } = {}) {
  return {
    from: over.from === undefined ? 'Leverantören AB <faktura@leverantoren.example>' : over.from,
    subject: over.subject === undefined ? null : over.subject,
    attachmentNames: over.attachmentNames ?? [],
  }
}

/** The cases of envelope-triage.test.ts, and every word of the old vocabulary alone. */
const ENVELOPE_CASES = [
  ...[
    'Faktura 10023 från Leverantören AB',
    'Fakturan för november',
    'Ditt kvitto från Circle K',
    'Your receipt from Anthropic, PBC',
    'Invoice #A-2041',
    'Orderbekräftelse 55120',
    'Bokningsbekräftelse: Scandic Malmö',
    'Payment confirmation for your subscription',
    'Kreditnota 77',
    'Din räkning för december',
    'Tack för din beställning!',
  ].map((subject) => envelope({ subject })),
  envelope({ subject: 'Hej!', attachmentNames: ['Faktura_10023.pdf'] }),
  envelope({ subject: null, attachmentNames: ['logo.png', 'receipt-2041.pdf'] }),
  envelope({ subject: 'Lunch på fredag?' }),
  envelope({ subject: 'Fwd: från Lisa', attachmentNames: ['scan0001.pdf'] }),
  envelope({ subject: 'Beräkning av budget' }),
  envelope({ subject: 'Nyhetsbrev: nya fakturamallar' }),
  envelope({ subject: 'Calendar invite: invoice review' }),
  envelope({ from: 'Företaget <Ekonomi@Foretaget.example>', subject: 'Faktura 1001' }),
  envelope({ from: 'ekonomi@foretaget.example', subject: 'Faktura 1001' }),
  envelope({ from: null, subject: 'Kvitto' }),
  ...[
    'faktur',
    'kvitto',
    'kreditnota',
    'orderbekräftelse',
    'bokningsbekräftelse',
    'betalningsbekräftelse',
    'köpbekräftelse',
    'beställningsbekräftelse',
    'din beställning',
    'ditt köp',
    'betalning mottagen',
    'hyresavi',
    'räkning',
    'underlag',
    'verifikat',
    'invoice',
    'receipt',
    'credit note',
    'credit memo',
    'order confirmation',
    'booking confirmation',
    'payment confirmation',
    'purchase confirmation',
    'your order',
    'your purchase',
    'payment received',
    'billing statement',
  ].flatMap((word) => [
    envelope({ subject: word.toUpperCase() }),
    envelope({ subject: 'Hej', attachmentNames: [`${word}.pdf`] }),
    envelope({ subject: `Om ${word}`, from: 'Nyhetsbrev <news@leverantoren.example>' }),
  ]),
  envelope({ subject: 'Beräkningsunderlag', from: 'Leverantören <ekonomi@foretaget.example >' }),
  envelope({ subject: 'Prenumerera på vår faktura-guide' }),
  envelope({ subject: 'Ny inbjudan: kvitto-workshop' }),
  envelope({ subject: null, attachmentNames: [] }),
  envelope({ from: 'Utan adress', subject: 'Faktura 9' }),
]

describe('sortEnvelope: the mailbox door opens exactly what it opened before', () => {
  it.each(ENVELOPE_CASES.map((e) => [e.subject ?? `(${e.attachmentNames.join(', ') || 'no subject'})`, e] as const))(
    '%s',
    (_label, mail) => {
      const before = previousTriage.isBusinessDocumentMail(mail, MAILBOX)
      expect(sortEnvelope(mail, { id: 'mailbox', mailboxAddress: MAILBOX }).open).toBe(before)
    },
  )

  it('keeps the receipt hunt on the same pre-filter', () => {
    for (const mail of ENVELOPE_CASES) {
      const before = previousTriage.looksLikeReceipt(mail.subject, mail.from)
      expect(looksLikeReceipt(mail.subject, mail.from)).toBe(before)
    }
  })

  it('says why a mail stays unread, in codes only', () => {
    const door = { id: 'mailbox' as const, mailboxAddress: MAILBOX }
    expect(sortEnvelope(envelope({ from: MAILBOX, subject: 'Faktura 1001' }), door)).toEqual({ open: false, reason: 'sent_by_mailbox' })
    expect(sortEnvelope(envelope({ subject: 'Nyhetsbrev: nya fakturamallar' }), door)).toEqual({ open: false, reason: 'newsletter_or_calendar' })
    expect(sortEnvelope(envelope({ subject: 'Lunch på fredag?' }), door)).toEqual({ open: false, reason: 'names_no_document' })
  })

  it('leaves unread a reply with nothing attached: people writing about a document, not the document', () => {
    const door = { id: 'mailbox' as const, mailboxAddress: MAILBOX }
    for (const subject of ['Re: Problem vid betalning av fakturan', 'SV: Kvitto saknas', 'Svar: faktura 1001', 'AW: Invoice #A-2041']) {
      expect(sortEnvelope(envelope({ subject }), door)).toEqual({ open: false, reason: 'conversation' })
    }
    // A supplier that replies with the invoice attached, and a forward, are opened as before.
    expect(sortEnvelope(envelope({ subject: 'Re: Faktura 1001', attachmentNames: ['Faktura_1001.pdf'] }), door).open).toBe(true)
    expect(sortEnvelope(envelope({ subject: 'Fwd: Kvitto från Circle K' }), door).open).toBe(true)
    expect(sortEnvelope(envelope({ subject: 'Regarding: invoice 4' }), door).open).toBe(true)
  })

  it('reads no word inside a mail address in the subject: the mailbox invoice@ is not an invoice', () => {
    const door = { id: 'mailbox' as const, mailboxAddress: 'invoice@bolaget.example' }
    for (const subject of [
      'Säkerhetsvarning för invoice@bolaget.example',
      "Your Project invoice@bolaget.example's Project is going to be paused",
      'Chat from Bolaget (invoice@bolaget.example)',
      'Ny inloggning på faktura@bolaget.example',
    ]) {
      expect(sortEnvelope(envelope({ subject }), door)).toEqual({ open: false, reason: 'names_no_document' })
    }
    // The words around the address still count, and an attachment's name as before.
    expect(sortEnvelope(envelope({ subject: 'Faktura 1001 till invoice@bolaget.example' }), door)).toEqual({
      open: true,
      expect: { kind: 'supplier_invoice', role: null },
    })
    expect(sortEnvelope(envelope({ subject: 'Till invoice@bolaget.example', attachmentNames: ['Kvitto_4711.pdf'] }), door).open).toBe(true)
  })

  it("leaves unread an issue tracker's notification, never the same host's billing mail", () => {
    const door = { id: 'mailbox' as const, mailboxAddress: MAILBOX }
    const ticket = 'crm | Korttransaktioner med kvitton (#1520)'
    expect(sortEnvelope(envelope({ from: '"Någon (@nagon)" <gitlab@mg.gitlab.com>', subject: ticket }), door)).toEqual({ open: false, reason: 'notification' })
    expect(sortEnvelope(envelope({ from: 'GitHub <notifications@github.com>', subject: '[org/repo] Faktura-export (#12)' }), door)).toEqual({ open: false, reason: 'notification' })
    expect(sortEnvelope(envelope({ from: 'Jira <jira@exempel.atlassian.net>', subject: 'Kvitto saknas' }), door)).toEqual({ open: false, reason: 'notification' })
    expect(sortEnvelope(envelope({ from: 'GitHub <noreply@github.com>', subject: '[GitHub] Payment receipt' }), door).open).toBe(true)
  })

  it('says what an opened mail is expected to hold, subject before attachment names', () => {
    const door = { id: 'mailbox' as const, mailboxAddress: MAILBOX }
    const expectOf = (mail: ReturnType<typeof envelope>) => {
      const sorted = sortEnvelope(mail, door)
      return sorted.open ? sorted.expect : null
    }
    expect(expectOf(envelope({ subject: 'Kreditnota 77' }))).toEqual({ kind: 'credit_note', role: null })
    expect(expectOf(envelope({ subject: 'Orderbekräftelse 55120' }))).toEqual({ kind: 'receipt', role: 'order_confirmation' })
    expect(expectOf(envelope({ subject: 'Bokningsbekräftelse: hotellet' }))).toEqual({ kind: 'receipt', role: 'booking_confirmation' })
    expect(expectOf(envelope({ subject: 'Ditt kvitto' }))).toEqual({ kind: 'receipt', role: 'receipt' })
    // A payment that went through is its receipt (Booking.com's "Betalning genomförd").
    expect(expectOf(envelope({ subject: 'Betalning genomförd' }))).toEqual({ kind: 'receipt', role: 'receipt' })
    expect(expectOf(envelope({ subject: 'Payment successful' }))).toEqual({ kind: 'receipt', role: 'receipt' })
    expect(expectOf(envelope({ subject: 'Faktura 10023' }))).toEqual({ kind: 'supplier_invoice', role: null })
    expect(expectOf(envelope({ subject: 'Hej', attachmentNames: ['underlag.pdf'] }))).toEqual({ kind: null, role: null })
    expect(expectOf(envelope({ subject: 'Faktura 10023', attachmentNames: ['kvitto.pdf'] }))).toEqual({ kind: 'supplier_invoice', role: null })
  })
})

// ---------------------------------------------------------------------------
// The content stage
// ---------------------------------------------------------------------------

const SUPPLIER = 'supplier-card-1'
const INVOICE_ID = 'supplier-invoice-1'
const BANK_ROW = 'bank-row-1'

function invoiceReading(over: Partial<SortableReading> = {}, invoice: NonNullable<SortableReading['invoice']> = {}): SortableReading {
  return {
    documentKind: 'supplier_invoice',
    supplier: { name: 'Leverantören AB' },
    invoice: { invoiceNumber: '1234', invoiceDate: '2026-11-02', ...invoice },
    totals: { subtotal: 800, vatAmount: 200, total: 1000 },
    lineItems: [{ description: 'Konsulttimmar' }],
    ...over,
  }
}

function registered(over: Partial<RegisteredSupplierInvoice> = {}): RegisteredSupplierInvoice {
  return {
    id: INVOICE_ID,
    supplier_invoice_number: '1234',
    arrival_number: 17,
    invoice_date: '2026-11-02',
    total: 1000,
    currency: 'SEK',
    ore_rounding: null,
    status: 'registered',
    voucher: null,
    payment: { state: 'unpaid' },
    ...over,
  }
}

function creditCandidate(over: Partial<CreditTargetCandidate> = {}): CreditTargetCandidate {
  return {
    supplier_invoice_id: INVOICE_ID,
    supplier_invoice_number: '1234',
    arrival_number: 17,
    supplier_id: SUPPLIER,
    supplier_name: 'Leverantören AB',
    invoice_date: '2026-11-02',
    status: 'registered',
    currency: 'SEK',
    total: 1000,
    ...over,
  }
}

const sort = (reading: SortableReading | null, facts: SortFacts = {}, over: Partial<SortReadingInput> = {}) =>
  sortReading({ door: 'intake_email', reading, facts, ...over })

/** A reminder told from its lines: one that names the reminder, which is never linked by itself. */
const REMINDER_LINES = [{ description: 'Konsulttimmar' }, { description: 'Betalningspåminnelse' }]
/** A reminder read as one, asking for exactly the invoice's amount: the one that links by itself. */
const exactReminder = (over: Partial<SortableReading> = {}, invoice: NonNullable<SortableReading['invoice']> = {}) =>
  invoiceReading({ documentRole: 'reminder', ...over }, invoice)

describe('sortReading: every reason belongs to its destination', () => {
  it('names a closed list of codes per destination, each code once', () => {
    const all = SORT_DESTINATIONS.flatMap((d) => [...SORT_REASONS[d]])
    expect(new Set(all).size).toBe(all.length)
    for (const code of all) expect(code).toMatch(/^[a-z_]+$/)
  })
})

describe('sortReading: inkommande', () => {
  it('keeps a receipt and a supplier invoice there', () => {
    expect(sort(invoiceReading())).toEqual({ destination: 'inkommande', reason: 'purchase', confidence: 'strong' })
    expect(sort({ documentKind: 'receipt', totals: { total: 129 } })).toMatchObject({ destination: 'inkommande', reason: 'purchase' })
  })

  it('is only likely of a purchase addressed to another company, and keeps it there', () => {
    const elsewhere = { buyer: { name: 'Solgläntan Bygg AB', orgNumber: null, vatNumber: null }, buyerIsOtherCompany: true }
    expect(sort({ ...invoiceReading(), ...elsewhere })).toEqual({ destination: 'inkommande', reason: 'addressed_elsewhere', confidence: 'likely' })
    expect(sort({ documentKind: 'receipt', totals: { total: 129 }, ...elsewhere })).toMatchObject({ reason: 'addressed_elsewhere', confidence: 'likely' })
    // The company's own sale names its customer as the buyer: it is never another company's.
    expect(sort({ documentKind: 'other', sellerIsOwnCompany: true, supplier: { name: null }, totals: { total: 500 }, ...elsewhere })).toMatchObject({
      reason: 'own_sale',
    })
    // A reminder that is exactly an invoice the company registered is the company's, whoever it names.
    expect(sort({ ...exactReminder(), ...elsewhere }, { supplierId: SUPPLIER, registeredInvoice: { number: registered(), reference: null } })).toMatchObject({
      destination: 'link_invoice',
    })
  })

  it('keeps the unread, the own sale and the unknown there', () => {
    expect(sort(null)).toMatchObject({ destination: 'inkommande', reason: 'unread' })
    expect(sort({ documentKind: 'other', sellerIsOwnCompany: true, supplier: { name: null }, totals: { total: 500 } })).toMatchObject({
      destination: 'inkommande',
      reason: 'own_sale',
    })
    expect(sort({ documentKind: 'other' })).toMatchObject({ destination: 'inkommande', reason: 'unknown' })
  })
})

describe('sortReading: link_invoice', () => {
  it('links a reminder to the supplier card invoice with its number and date, when it asks for exactly what is left', () => {
    const reading = exactReminder()
    expect(sort(reading, { supplierId: SUPPLIER, registeredInvoice: { number: registered(), reference: null } })).toEqual({
      destination: 'link_invoice',
      reason: 'reminder_invoice_number',
      confidence: 'exact',
      target: { supplierInvoiceId: INVOICE_ID },
    })
  })

  it('links a copy read as one, and a reminder that is the same document again by OCR, date and amount', () => {
    const copy = invoiceReading({ documentRole: 'copy' })
    expect(sort(copy, { registeredInvoice: { number: registered(), reference: null } })).toMatchObject({
      destination: 'link_invoice',
      reason: 'copy_invoice_number',
      confidence: 'exact',
    })
    const twin = registered({ id: 'supplier-invoice-2', supplier_invoice_number: '9' })
    const reminder = invoiceReading({ documentRole: 'reminder' }, { invoiceNumber: null })
    expect(sort(reminder, { registeredInvoice: { number: null, reference: { invoice: twin, count: 1, twin, needs_acknowledgement: true } } })).toEqual({
      destination: 'link_invoice',
      reason: 'reminder_same_document',
      confidence: 'exact',
      target: { supplierInvoiceId: 'supplier-invoice-2' },
    })
  })

  it('links a credit note to the invoice its billing reference names on its supplier card', () => {
    const credit = { documentKind: 'credit_note', invoice: { creditedInvoiceNumber: '1234' }, totals: { total: -1000 } }
    const full = { status: 'matched' as const, matched_on: 'invoice_number' as const, invoice: creditCandidate() }
    expect(sort(credit, { supplierId: SUPPLIER, creditTarget: full })).toEqual({
      destination: 'link_invoice',
      reason: 'credit_billing_reference',
      confidence: 'exact',
      target: { supplierInvoiceId: INVOICE_ID },
    })
    expect(sort(credit, { supplierId: SUPPLIER, creditTarget: { ...full, status: 'partial' } })).toMatchObject({
      destination: 'link_invoice',
      confidence: 'strong',
    })
  })

  it('does not take a reused invoice number for an exact link: the dates differ, or the reading has none', () => {
    const reminder = invoiceReading({ lineItems: REMINDER_LINES })
    const lastYears = registered({ invoice_date: '2025-11-02' })
    expect(sort(reminder, { registeredInvoice: { number: lastYears, reference: null } })).toEqual({
      destination: 'inkommande',
      reason: 'reminder_unmatched',
      confidence: 'likely',
    })
    const undated = invoiceReading({ lineItems: REMINDER_LINES }, { invoiceDate: null })
    expect(sort(undated, { registeredInvoice: { number: registered(), reference: null } })).toMatchObject({ reason: 'reminder_unmatched' })
    // A reference shared with another invoice that is not the same document again is no link either.
    const shared = registered({ id: 'supplier-invoice-3', supplier_invoice_number: '77' })
    expect(sort(reminder, { registeredInvoice: { number: null, reference: { invoice: shared, count: 3, twin: null, needs_acknowledgement: false } } })).toMatchObject({
      destination: 'inkommande',
      reason: 'reminder_unmatched',
    })
  })

  it('keeps a reminder that may charge for itself in Inkommande: any line naming a reminder, a fee or interest, or a higher total', () => {
    const facts = (invoice: RegisteredSupplierInvoice): SortFacts => ({ supplierId: SUPPLIER, registeredInvoice: { number: invoice, reference: null } })
    for (const line of ['Påminnelseavgift', 'Påminnelse', 'Betalningspåminnelse', 'Avgift', 'Månadsavgift', 'Dröjsmålsränta 8 %', 'Reminder fee', 'Late fee', 'Interest']) {
      const reading = exactReminder({ lineItems: [{ description: 'Konsulttimmar' }, { description: line }] })
      expect(sort(reading, facts(registered()))).toEqual({ destination: 'inkommande', reason: 'reminder_with_fee', confidence: 'strong' })
    }
    // Told from its lines, a reminder names itself, so it never links by itself.
    expect(sort(invoiceReading({ lineItems: REMINDER_LINES }), facts(registered()))).toMatchObject({ reason: 'reminder_with_fee' })
    // The fee only in the total: 1 060 asked for an invoice of 1 000.
    expect(sort(exactReminder({ totals: { total: 1060 } }), facts(registered()))).toMatchObject({ reason: 'reminder_with_fee' })
    // A coffee is no fee.
    expect(sort(exactReminder({ lineItems: [{ description: 'Coffee beans' }] }), facts(registered()))).toMatchObject({ destination: 'link_invoice' })
  })

  it('links a reminder only when its total is read and is exactly what is left; otherwise a person checks the amount', () => {
    const facts = (invoice: RegisteredSupplierInvoice): SortFacts => ({ supplierId: SUPPLIER, registeredInvoice: { number: invoice, reference: null } })
    const differs = { destination: 'inkommande', reason: 'reminder_amount_differs', confidence: 'strong' }
    expect(sort(exactReminder({ totals: { total: null } }), facts(registered()))).toEqual(differs)
    expect(sort(exactReminder({ totals: { total: 999 } }), facts(registered()))).toEqual(differs)
    expect(sort(exactReminder(), facts(registered({ status: 'paid', payment: { state: 'paid', paid_at: null } })))).toEqual(differs)
    // Partly paid: what is left, exactly, links; more is a fee, less a difference.
    const partly = registered({ payment: { state: 'partially_paid', paid_amount: 400 } })
    expect(sort(exactReminder({ totals: { total: 600 } }), facts(partly))).toMatchObject({ destination: 'link_invoice' })
    expect(sort(exactReminder({ totals: { total: 1000 } }), facts(partly))).toMatchObject({ reason: 'reminder_with_fee' })
    expect(sort(exactReminder({ totals: { total: 500 } }), facts(partly))).toEqual(differs)
    // What the invoice list asks for, öresavrundning applied where the invoice has it, and no other.
    expect(sort(exactReminder({ totals: { total: 1000 } }), facts(registered({ total: 999.6, ore_rounding: true })))).toMatchObject({ destination: 'link_invoice' })
    expect(sort(exactReminder({ totals: { total: 1000 } }), facts(registered({ total: 999.6 })))).toMatchObject({ reason: 'reminder_with_fee' })
    expect(sort(exactReminder({ totals: { total: 999.99 } }), facts(registered()))).toEqual(differs)
    // A copy restates its invoice: its amount is never a fee.
    expect(sort(invoiceReading({ documentRole: 'copy' }), facts(registered({ status: 'paid', payment: { state: 'paid', paid_at: null } })))).toMatchObject({
      destination: 'link_invoice',
      reason: 'copy_invoice_number',
    })
  })

  it('does not link across currencies', () => {
    const reminder = invoiceReading({ documentRole: 'reminder' }, { currency: 'EUR' })
    expect(sort(reminder, { registeredInvoice: { number: registered(), reference: null } })).toMatchObject({ destination: 'inkommande', reason: 'reminder_unmatched' })
  })

  it('leaves a supplier invoice that matches a registered one to a person unless it reads as a reminder or a copy', () => {
    expect(sort(invoiceReading(), { registeredInvoice: { number: registered(), reference: null } })).toMatchObject({
      destination: 'inkommande',
      reason: 'purchase',
    })
  })

  it('leaves a credit note to a person without a reference on its supplier card, or when the amount is off', () => {
    const credit = { documentKind: 'credit_note', invoice: { creditedInvoiceNumber: '1234' }, totals: { total: -1000 } }
    const target = { status: 'matched' as const, matched_on: 'invoice_number' as const, invoice: creditCandidate() }
    expect(sort(credit, { creditTarget: target })).toMatchObject({ destination: 'inkommande', reason: 'credit_unmatched' })
    expect(sort(credit, { supplierId: 'another-card', creditTarget: target })).toMatchObject({ reason: 'credit_unmatched' })
    expect(sort(credit, { supplierId: SUPPLIER, creditTarget: { ...target, status: 'amount_differs' } })).toMatchObject({ reason: 'credit_unmatched' })
    expect(sort(credit, { supplierId: SUPPLIER, creditTarget: { ...target, matched_on: 'supplier_amount' } })).toMatchObject({ reason: 'credit_unmatched' })
    const unreferenced = { documentKind: 'credit_note', totals: { total: -1000 } }
    expect(sort(unreferenced, { supplierId: SUPPLIER, creditTarget: target })).toMatchObject({ reason: 'credit_unmatched' })
  })
})

describe('sortReading: task', () => {
  const decision = { docType: 'decision.skatteverket', underlag: false, decidedBy: 'model' as const }

  it('makes a task of a letter shown to be one, with nothing on it to book', () => {
    expect(sort({ documentKind: 'government_letter', supplier: { name: 'Skatteverket' } }, { arkiv: decision })).toEqual({
      destination: 'task',
      reason: 'authority_letter',
      confidence: 'likely',
    })
    expect(sort({ documentKind: 'government_letter', documentRole: 'letter', supplier: { name: 'Bolagsverket' } })).toMatchObject({
      destination: 'task',
      reason: 'authority_letter',
    })
    expect(sort({ documentKind: 'other', documentRole: 'notice' })).toMatchObject({ destination: 'task', reason: 'bank_notice' })
  })

  it('wants positive evidence: a government letter nobody showed to be a letter stays in Inkommande', () => {
    expect(sort({ documentKind: 'government_letter', supplier: { name: 'Bolagsverket' } })).toEqual({
      destination: 'inkommande',
      reason: 'unknown',
      confidence: 'likely',
    })
    expect(sort({ documentKind: 'other' })).toMatchObject({ destination: 'inkommande', reason: 'unknown' })
  })

  it('never makes a task by the door: a Kivra delivery sorts as any other document', () => {
    for (const reading of [{ documentKind: 'other' }, { documentKind: 'government_letter' }, { documentKind: 'other', documentRole: 'notice' }]) {
      expect(sort(reading, {}, { door: 'kivra' })).toEqual(sort(reading, {}, { door: 'intake_email' }))
    }
    expect(sort({ documentKind: 'other' }, {}, { door: 'kivra' })).toMatchObject({ destination: 'inkommande' })
  })

  it("takes a digital mailbox's word that it is a letter as the role the reading did not name, for any door", () => {
    const said = { doorContext: doorContextOf({ intake_source: 'kivra', mailbox_kind: 'letter' }) }
    const authority = { documentKind: 'government_letter', supplier: { name: 'Skatteverket' } }
    for (const door of ['kivra', 'billo', 'intake_email', 'mailbox', 'peppol'] as const) {
      expect(sort(authority, {}, { ...said, door })).toEqual({ destination: 'task', reason: 'authority_letter', confidence: 'likely' })
    }
    // Below the reading: a role the reading names wins, and a letter's role never fits another kind.
    expect(sort({ ...authority, documentRole: 'notice' }, {}, said)).toMatchObject({ destination: 'task', reason: 'authority_letter' })
    expect(sort({ documentKind: 'other' }, {}, said)).toMatchObject({ destination: 'inkommande', reason: 'unknown' })
    expect(sort({ documentKind: 'supplier_invoice', totals: { total: 990 } }, {}, said)).toMatchObject({ destination: 'inkommande', reason: 'purchase' })
    // A mailbox's bill stays in Inkommande: anything to book keeps a letter there too.
    expect(sort({ ...authority, invoice: { dueDate: '2026-12-12' } }, {}, said)).toMatchObject({ destination: 'inkommande' })
    expect(sort({ ...authority, totals: { total: 86 } }, {}, said)).toMatchObject({ destination: 'inkommande', reason: 'bill_seen' })
    // The other kinds a mailbox names say nothing more than the kind hint does.
    for (const mailbox_kind of ['invoice', 'receipt', 'other', null, undefined]) expect(doorContextOf({ mailbox_kind })).toBeNull()
    expect(doorContextOf(null)).toBeNull()
  })

  it('keeps a letter with anything a booking could use in Inkommande', () => {
    const letter = { documentKind: 'government_letter', documentRole: 'letter' }
    for (const total of [86, -86, '420']) {
      expect(sort({ ...letter, totals: { total } }, { arkiv: decision })).toEqual({ destination: 'inkommande', reason: 'bill_seen', confidence: 'strong' })
    }
    const usable: SortableReading[] = [
      { ...letter, invoice: { dueDate: '2026-12-12' } },
      { ...letter, invoice: { paymentReference: '1655123456789' } },
      { ...letter, supplier: { name: 'Skatteverket', bankgiro: '5050-1055' } },
      { ...letter, lineItems: [{ description: 'Debiterad preliminärskatt', lineTotal: 12000 }] },
      { ...letter, prominentAmounts: [{ amount: 3500 }] },
      { ...letter, totals: { subtotal: 100, total: null } },
    ]
    for (const reading of usable) {
      expect(sort(reading, { arkiv: decision })).toMatchObject({ destination: 'inkommande' })
    }
    expect(sort({ documentKind: 'other', documentRole: 'notice', totals: { total: 1500 } })).toMatchObject({ destination: 'inkommande' })
  })

  it('never makes a task of a skattekonto statement, or of what Arkiv reads as underlag', () => {
    const letter = { documentKind: 'government_letter', documentRole: 'letter' }
    expect(sort(letter, { arkiv: { docType: 'tax_account_statement', underlag: false, decidedBy: 'model' } })).toMatchObject({ destination: 'inkommande' })
    expect(sort(letter, { arkiv: { docType: 'supplier_invoice', underlag: true, decidedBy: 'model' } })).toMatchObject({
      destination: 'inkommande',
      reason: 'unknown',
    })
  })

  it('sends a letter Arkiv typed to Dokument when the company sees the section, before it could be a task', () => {
    expect(sort({ documentKind: 'government_letter' }, { arkiv: decision, dokumentSectionOpen: true })).toMatchObject({
      destination: 'dokument',
      reason: 'arkiv_type',
    })
  })

  it('reads a declared receipt as a receipt, never as a letter', () => {
    expect(sort({ documentKind: 'government_letter' }, { arkiv: decision }, { kindHint: 'receipt' })).toMatchObject({ destination: 'inkommande', reason: 'purchase' })
  })
})

describe('sortReading: bank_pair', () => {
  const confirmation = { documentKind: 'receipt', documentRole: 'order_confirmation', totals: { total: 1299 } }

  it('pairs an order or booking confirmation with the bank row that paid it', () => {
    expect(sort(confirmation, { bankMatch: { transactionId: BANK_ROW, level: 'stark' } })).toEqual({
      destination: 'bank_pair',
      reason: 'order_confirmation',
      confidence: 'strong',
      target: { transactionId: BANK_ROW },
    })
    expect(sort({ ...confirmation, documentRole: 'booking_confirmation' }, { bankMatch: { transactionId: BANK_ROW, level: 'paired' } })).toMatchObject({
      destination: 'bank_pair',
      reason: 'booking_confirmation',
      confidence: 'exact',
    })
  })

  it('keeps a confirmation in Inkommande without a bank row, or with one that rests on the amount alone', () => {
    expect(sort(confirmation)).toMatchObject({ destination: 'inkommande', reason: 'confirmation_unpaired' })
    expect(sort(confirmation, { bankMatch: { transactionId: BANK_ROW, level: 'mojlig' } })).toMatchObject({ reason: 'confirmation_unpaired' })
  })

  it('does not trust a role given against the kind', () => {
    expect(sort({ ...confirmation, documentKind: 'supplier_invoice' }, { bankMatch: { transactionId: BANK_ROW, level: 'exakt' } })).toMatchObject({
      destination: 'inkommande',
      reason: 'purchase',
    })
  })
})

describe('sortReading: dokument', () => {
  const agreement = { documentKind: 'other' }
  const arkiv = { docType: 'agreement.rental', underlag: false, decidedBy: 'model' as const }

  it('sends a record Arkiv typed to Dokument when the company sees the section', () => {
    expect(sort(agreement, { arkiv, dokumentSectionOpen: true })).toEqual({ destination: 'dokument', reason: 'arkiv_type', confidence: 'likely' })
    expect(sort(agreement, { arkiv: { ...arkiv, decidedBy: 'human' }, dokumentSectionOpen: true })).toEqual({
      destination: 'dokument',
      reason: 'person_arkiv_type',
      confidence: 'exact',
    })
  })

  it('keeps it out of Dokument when the section is closed or the inbox saw a bill, as Arkiv routing does', () => {
    expect(sort(agreement, { arkiv })).toMatchObject({ destination: 'inkommande' })
    expect(sort({ documentKind: 'other', totals: { total: 5000 } }, { arkiv: { ...arkiv, docType: 'other' }, dokumentSectionOpen: true })).toMatchObject({
      destination: 'inkommande',
      reason: 'bill_seen',
    })
    expect(sort({ documentKind: 'receipt' }, { arkiv, dokumentSectionOpen: true })).toMatchObject({ destination: 'inkommande', reason: 'purchase' })
  })

  it("keeps a declared invoice or receipt in Inkommande on the model's type, and moves it on a person's", () => {
    for (const kindHint of ['supplier_invoice', 'receipt']) {
      expect(sort(agreement, { arkiv, dokumentSectionOpen: true, declaredKind: kindHint }, { kindHint })).toMatchObject({ destination: 'inkommande', reason: 'purchase' })
      expect(sort(agreement, { arkiv: { ...arkiv, decidedBy: 'human' }, dokumentSectionOpen: true, declaredKind: kindHint }, { kindHint })).toMatchObject({
        destination: 'dokument',
        reason: 'person_arkiv_type',
      })
      // The hint alone is Arkiv's own queueing: its later type moves the item.
      expect(sort(agreement, { arkiv, dokumentSectionOpen: true }, { kindHint })).toMatchObject({ destination: 'dokument', reason: 'arkiv_type' })
    }
  })
})

describe('declaredKindOf: a kind somebody declared, never the one Arkiv queued the document as', () => {
  it('reads the hint of the inbox address, a partner and a digital mailbox', () => {
    for (const channel_context of [
      null,
      undefined,
      { channel: 'partner_api', intake_source: 'partner_api', partner_key_label: null, external_ref: null },
      { intake_source: 'kivra', external_ref: 'ref-1', mailbox_kind: 'invoice' },
    ]) {
      expect(declaredKindOf({ kind_hint: 'supplier_invoice', channel_context })).toBe('supplier_invoice')
      expect(declaredKindOf({ kind_hint: null, channel_context })).toBeNull()
    }
    expect(declaredKindOf({})).toBeNull()
  })

  it("is none for an item Arkiv queued, whose context is the door's stamp alone", () => {
    for (const intake_source of ['upload', 'partner_api', 'migration', 'intake_email']) {
      expect(declaredKindOf({ kind_hint: 'supplier_invoice', channel_context: { intake_source } })).toBeNull()
    }
  })

  it('reads the same after the re-check of older open items stamped the item', () => {
    const rechecked_at = '2026-12-01T04:00:00.000Z'
    expect(declaredKindOf({ kind_hint: 'supplier_invoice', channel_context: { intake_source: 'upload', rechecked_at } })).toBeNull()
    // The inbox address writes no context, so the stamp is all there is: the sender's kind still stands.
    expect(declaredKindOf({ kind_hint: 'supplier_invoice', channel_context: { rechecked_at } })).toBe('supplier_invoice')
    expect(declaredKindOf({ kind_hint: 'supplier_invoice', channel_context: { intake_source: 'partner_api', channel: 'partner_api', rechecked_at } })).toBe('supplier_invoice')
  })
})

describe('leavesForDokument: the one rule Arkiv routing and sortReading move a record by', () => {
  const record = { reading: { documentKind: 'other' }, docType: 'minutes.board', declaredKind: null, personUpload: false, dokumentSectionOpen: true }

  it("names whose type moved it, and keeps a person's own upload for a person's type", () => {
    expect(leavesForDokument({ ...record, decidedBy: 'model' })).toBe('arkiv_type')
    expect(leavesForDokument({ ...record, decidedBy: 'human' })).toBe('person_arkiv_type')
    expect(leavesForDokument({ ...record, decidedBy: 'model', personUpload: true })).toBeNull()
    expect(leavesForDokument({ ...record, decidedBy: 'human', personUpload: true })).toBe('person_arkiv_type')
  })

  it("keeps what the sender declared a receipt or an invoice for a person's type", () => {
    for (const declaredKind of ['supplier_invoice', 'receipt']) {
      expect(leavesForDokument({ ...record, decidedBy: 'model', declaredKind })).toBeNull()
      expect(leavesForDokument({ ...record, decidedBy: 'model', reading: null, docType: 'other', declaredKind })).toBeNull()
      expect(leavesForDokument({ ...record, decidedBy: 'human', declaredKind })).toBe('person_arkiv_type')
    }
  })

  it('moves nothing for a company without the section, or where the inbox reader saw a bill; an unread item moves', () => {
    expect(leavesForDokument({ ...record, decidedBy: 'human', dokumentSectionOpen: false })).toBeNull()
    expect(leavesForDokument({ ...record, decidedBy: 'human', reading: { documentKind: 'receipt' } })).toBeNull()
    expect(leavesForDokument({ ...record, decidedBy: 'model', reading: { documentKind: 'other', totals: { total: 5 } }, docType: 'other' })).toBeNull()
    expect(leavesForDokument({ ...record, decidedBy: 'model', reading: null })).toBe('arkiv_type')
  })
})

describe("sortReading: a person's own upload", () => {
  const person: SortFacts = { personUpload: true }

  it('stays in Inkommande whatever the reading and the machine facts say', () => {
    const cases: Array<[SortableReading | null, SortFacts]> = [
      [invoiceReading({ lineItems: REMINDER_LINES }), { supplierId: SUPPLIER, registeredInvoice: { number: registered(), reference: null } }],
      [{ documentKind: 'credit_note', invoice: { creditedInvoiceNumber: '1234' } }, { supplierId: SUPPLIER, creditTarget: { status: 'matched', matched_on: 'invoice_number', invoice: creditCandidate() } }],
      [{ documentKind: 'government_letter' }, {}],
      [{ documentKind: 'receipt', documentRole: 'order_confirmation' }, { bankMatch: { transactionId: BANK_ROW, level: 'exakt' } }],
      [{ documentKind: 'other' }, { arkiv: { docType: 'minutes.board', underlag: false, decidedBy: 'model' }, dokumentSectionOpen: true }],
      [null, {}],
    ]
    for (const [reading, facts] of cases) {
      expect(sort(reading, { ...facts, ...person }, { door: 'upload' })).toEqual({ destination: 'inkommande', reason: 'person_upload', confidence: 'exact' })
    }
    expect(sort({ documentKind: 'other' }, person, { door: 'kivra' })).toMatchObject({ reason: 'person_upload' })
  })

  it("leaves it only for the person's own type in Dokument, as Arkiv routing does", () => {
    const typed = { arkiv: { docType: 'minutes.board', underlag: false, decidedBy: 'human' as const }, dokumentSectionOpen: true }
    expect(sort({ documentKind: 'other' }, { ...typed, ...person }, { door: 'upload' })).toMatchObject({ destination: 'dokument', reason: 'person_arkiv_type' })
    expect(sort({ documentKind: 'receipt' }, { ...typed, ...person }, { door: 'upload' })).toMatchObject({ destination: 'inkommande', reason: 'person_upload' })
  })
})

describe('documentRoleOf', () => {
  it('takes the role read when it fits the kind, and tells only a reminder from the lines without one', () => {
    expect(documentRoleOf({ documentRole: 'copy' }, 'supplier_invoice')).toBe('copy')
    expect(documentRoleOf({ documentRole: 'copy' }, 'receipt')).toBeNull()
    expect(documentRoleOf({ documentRole: 'something' }, 'supplier_invoice')).toBeNull()
    expect(documentRoleOf({ lineItems: [{ description: 'Reminder fee' }] }, 'supplier_invoice')).toBe('reminder')
    expect(documentRoleOf({ lineItems: [{ description: 'Betalningspåminnelse' }] }, 'supplier_invoice')).toBe('reminder')
    expect(documentRoleOf({ lineItems: [{ description: 'Påminnelseavgift' }] }, 'receipt')).toBeNull()
    expect(documentRoleOf({ lineItems: [{ description: 'Dröjsmålsränta' }] }, 'supplier_invoice')).toBeNull()
    expect(documentRoleOf({}, 'supplier_invoice')).toBeNull()
  })

  it("takes the door's role only where the reading names none, and only when it fits the kind", () => {
    expect(documentRoleOf({}, 'government_letter', 'letter')).toBe('letter')
    expect(documentRoleOf({}, 'other', 'letter')).toBe('letter')
    expect(documentRoleOf({ documentRole: 'notice' }, 'government_letter', 'letter')).toBe('notice')
    expect(documentRoleOf({ documentRole: 'invoice' }, 'government_letter', 'letter')).toBeNull()
    expect(documentRoleOf({}, 'supplier_invoice', 'letter')).toBeNull()
    expect(documentRoleOf({}, null, 'letter')).toBeNull()
  })
})

describe('inboxSawABill (moved here from Arkiv routing)', () => {
  it('reads as it did for Arkiv routing', () => {
    expect(inboxSawABill({ documentKind: 'supplier_invoice' }, 'customer_invoice')).toBe(true)
    expect(inboxSawABill({ documentKind: 'government_letter', totals: { total: 86 } }, 'decision.skatteverket')).toBe(true)
    expect(inboxSawABill({ documentKind: 'other', totals: { total: 5000 } }, 'minutes.board')).toBe(false)
    expect(inboxSawABill({ documentKind: 'other', totals: { total: 5000 } }, 'other')).toBe(true)
    expect(inboxSawABill(null, 'other')).toBe(false)
  })
})
