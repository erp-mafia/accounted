import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { BulkSendCompanyFacts } from '@/lib/invoices/bulk-send-plan'
import type { Logger } from '@/lib/logger'
import type { Customer, Invoice } from '@/types'

// Nothing stands unlinked in these tests: unlinked-verifikat.test.ts covers the check itself.
vi.mock('@/lib/invoices/unlinked-verifikat', () => ({ unlinkedVerifikatRefusal: vi.fn(async () => null) }))

const mockLoadFacts = vi.fn()
vi.mock('@/lib/invoices/bulk-send-facts', () => ({
  loadBulkSendCompanyFacts: (...args: unknown[]) => mockLoadFacts(...args),
}))
const mockSendViaPeppol = vi.fn()
vi.mock('@/lib/invoices/peppol-send-service', () => ({
  sendInvoiceViaPeppol: (...args: unknown[]) => mockSendViaPeppol(...args),
}))
const mockSendToMailbox = vi.fn()
vi.mock('@/lib/invoices/digital-mailbox-send', () => ({
  sendInvoiceToDigitalMailbox: (...args: unknown[]) => mockSendToMailbox(...args),
}))

import { recurringSendWay, sendRecurringInvoiceByWay } from '@/lib/invoices/recurring-send-way'

const supabase = { tag: 'session' } as unknown as SupabaseClient
const service = { tag: 'service' } as unknown as SupabaseClient
const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: vi.fn() } as unknown as Logger
const ctx = { supabase, service, companyId: 'company-1', userId: 'user-1', log }

function facts(overrides: Partial<BulkSendCompanyFacts> = {}): BulkSendCompanyFacts {
  return { canEmail: true, isSandbox: false, peppol: null, mailboxProviders: [], sendOrder: null, sendsIssued: true, ...overrides }
}

function draft(customer: Partial<Customer>): Invoice & { customer: Customer } {
  return {
    id: 'inv-1',
    status: 'draft',
    document_type: 'invoice',
    credited_invoice_id: null,
    total: 1250,
    currency: 'SEK',
    invoice_number: null,
    customer: {
      customer_type: 'swedish_business',
      org_number: '556677-8899',
      email: 'ekonomi@kund.example',
      invoice_send_way: null,
      ...customer,
    },
  } as unknown as Invoice & { customer: Customer }
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('recurringSendWay: the way the invoice list would send the draft', () => {
  it("takes the customer's Skickas som when the company sends that way", async () => {
    mockLoadFacts.mockResolvedValue(facts({ mailboxProviders: ['kivra'] }))
    await expect(recurringSendWay({ supabase, service, companyId: 'company-1', invoice: draft({ invoice_send_way: 'kivra' }), log })).resolves.toBe('kivra')
    expect(mockLoadFacts).toHaveBeenCalledWith(expect.objectContaining({ supabase, service, companyId: 'company-1', role: null }))
  })

  it("takes an e-faktura the customer's card names when the company sends e-fakturor", async () => {
    mockLoadFacts.mockResolvedValue(facts({ peppol: { remainingSends: null } }))
    await expect(recurringSendWay({ supabase, service, companyId: 'company-1', invoice: draft({ invoice_send_way: 'peppol' }), log })).resolves.toBe('peppol')
  })

  it("follows the company's send order when the card names no way, as the list does", async () => {
    mockLoadFacts.mockResolvedValue(facts({ peppol: { remainingSends: null }, sendOrder: ['peppol', 'email'] }))
    await expect(recurringSendWay({ supabase, service, companyId: 'company-1', invoice: draft({}), log })).resolves.toBe('peppol')
  })

  it('stays on e-post when the card names Kivra but the company does not send through it', async () => {
    mockLoadFacts.mockResolvedValue(facts({ mailboxProviders: [] }))
    await expect(recurringSendWay({ supabase, service, companyId: 'company-1', invoice: draft({ invoice_send_way: 'kivra' }), log })).resolves.toBe('email')
  })

  it('stays on e-post with neither a way on the card nor an order', async () => {
    mockLoadFacts.mockResolvedValue(facts({ peppol: { remainingSends: null }, mailboxProviders: ['kivra'] }))
    await expect(recurringSendWay({ supabase, service, companyId: 'company-1', invoice: draft({}), log })).resolves.toBe('email')
  })

  it('stays on e-post when the facts cannot be read: the send as it was before', async () => {
    mockLoadFacts.mockRejectedValue(new Error('statement timeout'))
    await expect(recurringSendWay({ supabase, service, companyId: 'company-1', invoice: draft({ invoice_send_way: 'kivra' }), log })).resolves.toBe('email')
  })
})

describe('sendRecurringInvoiceByWay: Kivra and Billo', () => {
  it('sends through the mailbox send, the run\'s own draft only, with the service client', async () => {
    mockSendToMailbox.mockResolvedValue({ ok: true, data: { issued: true } })
    await expect(sendRecurringInvoiceByWay(ctx, 'inv-1', 'kivra')).resolves.toEqual({ kind: 'sent' })
    expect(mockSendToMailbox).toHaveBeenCalledWith(
      expect.objectContaining({ supabase, service, companyId: 'company-1', userId: 'user-1' }),
      'inv-1',
      'kivra',
      { draftOnly: true },
    )
  })

  it('a customer without a mailbox is a refusal before anything is issued: the run sends by e-post', async () => {
    mockSendToMailbox.mockResolvedValue({ ok: false, code: 'DIGITAL_MAILBOX_RECIPIENT_NOT_REACHABLE' })
    await expect(sendRecurringInvoiceByWay(ctx, 'inv-1', 'kivra')).resolves.toEqual({
      kind: 'refused',
      reason: 'Kunden har ingen brevlåda hos Kivra.',
    })
  })

  it('sending that is not active is a refusal too, with the send\'s own sentence', async () => {
    mockSendToMailbox.mockResolvedValue({ ok: false, code: 'DIGITAL_MAILBOX_SENDING_NOT_ACTIVE', messageSv: 'Billo-utskick är inte aktiverat.' })
    await expect(sendRecurringInvoiceByWay(ctx, 'inv-1', 'billo')).resolves.toEqual({
      kind: 'refused',
      reason: 'Fakturan kunde inte skickas till Billo. Billo-utskick är inte aktiverat.',
    })
  })

  it('a send that failed after the invoice was issued is no refusal: no e-post as well', async () => {
    mockSendToMailbox.mockResolvedValue({ ok: false, code: 'DIGITAL_MAILBOX_SEND_FAILED', details: { issued: true } })
    const attempt = await sendRecurringInvoiceByWay(ctx, 'inv-1', 'kivra')
    expect(attempt.kind).toBe('failed')
    expect(attempt).toMatchObject({ warning: expect.stringContaining('till Kivra blev inte bekräftat') })
  })

  it('an invoice issued elsewhere meanwhile is no refusal either', async () => {
    mockSendToMailbox.mockResolvedValue({ ok: false, code: 'INVOICE_ALREADY_SENT' })
    await expect(sendRecurringInvoiceByWay(ctx, 'inv-1', 'kivra')).resolves.toMatchObject({ kind: 'failed' })
  })
})

describe('sendRecurringInvoiceByWay: a refused verifikat', () => {
  const STOPPED = 'Auto-utskick stoppades: fakturan kunde inte bokföras och har inte skickats till kunden.'
  const FIX = 'Fakturan ligger kvar som utkast: åtgärda orsaken (i schemat om den kommer därifrån) och skicka fakturan manuellt.'

  it('says so with the reason, as the e-post send does, when the e-faktura issue was refused', async () => {
    mockSendViaPeppol.mockResolvedValue({ ok: false, code: 'INVOICE_MARK_SENT_BOOK_FAILED', details: { reason: 'Dimensionen Projekt saknas.' } })
    await expect(sendRecurringInvoiceByWay(ctx, 'inv-1', 'peppol')).resolves.toEqual({
      kind: 'failed',
      warning: `${STOPPED} Dimensionen Projekt saknas. ${FIX}`,
    })
  })

  it('reads the reason off the engine error the mailbox send hands back', async () => {
    const { FiscalPeriodNotFoundError } = await import('@/lib/bookkeeping/errors')
    const bookingError = new FiscalPeriodNotFoundError()
    mockSendToMailbox.mockResolvedValue({ ok: false, code: 'INVOICE_MARK_SENT_BOOK_FAILED', bookingError })
    const attempt = await sendRecurringInvoiceByWay(ctx, 'inv-1', 'kivra')
    if (attempt.kind !== 'failed') throw new Error(`expected a failed send, got ${attempt.kind}`)
    expect(attempt.warning.startsWith(`${STOPPED} `)).toBe(true)
    expect(attempt.warning.endsWith(` ${FIX}`)).toBe(true)
    // The engine's reason sits between the two sentences.
    expect(attempt.warning.length).toBeGreaterThan(STOPPED.length + FIX.length + 2)
  })

  it('an engine error under its own code counts as a refused verifikat too', async () => {
    const { FiscalPeriodNotFoundError } = await import('@/lib/bookkeeping/errors')
    const error = new FiscalPeriodNotFoundError()
    mockSendViaPeppol.mockResolvedValue({ ok: false, code: 'FISCAL_PERIOD_NOT_FOUND', error })
    await expect(sendRecurringInvoiceByWay(ctx, 'inv-1', 'peppol')).resolves.toMatchObject({
      kind: 'failed',
      warning: expect.stringContaining('kunde inte bokföras'),
    })
  })

  // The issue step refuses an invoice date no open fiscal year covers under
  // its own codes, with the date in its sentence: a refused verifikat, the
  // draft untouched, as the e-post send says it.
  it('says the issue step\'s sentence when no fiscal year covers the invoice date', async () => {
    const dated =
      'Det finns inget räkenskapsår som täcker fakturadatumet 2027-01-07. Skapa räkenskapsåret under Inställningar → Bokföring och skatt → Räkenskapsår, eller ändra fakturadatumet. Är företagets första räkenskapsår kortare än tolv månader kan du i stället förlänga det där, till högst 18 månader.'
    mockSendToMailbox.mockResolvedValue({
      ok: false,
      code: 'INVOICE_BOOK_NO_FISCAL_PERIOD',
      details: { invoiceDate: '2027-01-07' },
      messageSv: dated,
      messageEn: 'No fiscal year covers the invoice date 2027-01-07.',
    })
    await expect(sendRecurringInvoiceByWay(ctx, 'inv-1', 'kivra')).resolves.toEqual({
      kind: 'failed',
      warning: `${STOPPED} ${dated} ${FIX}`,
    })
  })

  it('says the lock, never its machine reason, when the invoice date is in a closed year', async () => {
    mockSendViaPeppol.mockResolvedValue({
      ok: false,
      code: 'PERIOD_LOCKED',
      details: { reason: 'period_is_closed', fiscal_period_id: 'fp-2025', invoice_date: '2025-12-20' },
    })
    await expect(sendRecurringInvoiceByWay(ctx, 'inv-1', 'peppol')).resolves.toEqual({
      kind: 'failed',
      warning: `${STOPPED} Bokföringen är låst för denna period. ${FIX}`,
    })
  })
})

describe('sendRecurringInvoiceByWay: e-faktura', () => {
  it('sends through the e-faktura send as the schedule\'s person, with the service client, the run\'s own draft only', async () => {
    mockSendViaPeppol.mockResolvedValue({ ok: true, created: true, data: { issuance: { ok: true, partial_failures: [] } } })
    await expect(sendRecurringInvoiceByWay(ctx, 'inv-1', 'peppol')).resolves.toEqual({ kind: 'sent' })
    expect(mockSendViaPeppol).toHaveBeenCalledWith(
      expect.objectContaining({ supabase, companyId: 'company-1', userId: 'user-1' }),
      'inv-1',
      { service, draftOnly: true },
    )
  })

  it('names a step after the send that did not finish', async () => {
    mockSendViaPeppol.mockResolvedValue({
      ok: true,
      data: { issuance: { ok: true, partial_failures: [{ step: 'archive', reason: 'Fakturans PDF kunde inte arkiveras.' }] } },
    })
    await expect(sendRecurringInvoiceByWay(ctx, 'inv-1', 'peppol')).resolves.toEqual({
      kind: 'sent',
      warning: 'Fakturan skickades, men: Fakturans PDF kunde inte arkiveras.',
    })
  })

  it('a customer the network does not know is a refusal: the run sends by e-post', async () => {
    mockSendViaPeppol.mockResolvedValue({ ok: false, code: 'PEPPOL_RECIPIENT_NOT_REACHABLE' })
    await expect(sendRecurringInvoiceByWay(ctx, 'inv-1', 'peppol')).resolves.toEqual({
      kind: 'refused',
      reason: 'Kunden tar inte emot e-fakturor via Peppol.',
    })
  })

  it('an invoice issued with its books unread is left for Bokför, not sent by e-post as well', async () => {
    mockSendViaPeppol.mockResolvedValue({ ok: false, code: 'INVOICE_MARK_SENT_BOOKING_UNREAD' })
    await expect(sendRecurringInvoiceByWay(ctx, 'inv-1', 'peppol')).resolves.toEqual({
      kind: 'failed',
      warning: expect.stringContaining('Öppna fakturan och välj Bokför, eller registrera betalningen'),
    })
  })

  it('a draft changed while it was being issued says so, and is not sent by e-post as well', async () => {
    mockSendViaPeppol.mockResolvedValue({ ok: false, code: 'INVOICE_CHANGED_DURING_ISSUE' })
    await expect(sendRecurringInvoiceByWay(ctx, 'inv-1', 'peppol')).resolves.toEqual({
      kind: 'failed',
      warning: expect.stringContaining('Fakturan ändrades medan den ställdes ut. Inget har skickats eller bokförts.'),
    })
  })

  it('a month without sends left is a refusal too', async () => {
    mockSendViaPeppol.mockResolvedValue({ ok: false, code: 'PEPPOL_SEND_LIMIT_REACHED' })
    await expect(sendRecurringInvoiceByWay(ctx, 'inv-1', 'peppol')).resolves.toEqual({
      kind: 'refused',
      reason: 'Fakturan kunde inte skickas som e-faktura.',
    })
  })

  it.each(['PEPPOL_SUBMISSION_FAILED', 'PEPPOL_SUBMISSION_REJECTED', 'PEPPOL_DUPLICATE_INVOICE_NUMBER', 'INTERNAL_ERROR'])(
    '%s may have reached the network or stopped the issue: no e-post as well',
    async (code) => {
      mockSendViaPeppol.mockResolvedValue({ ok: false, code, messageSv: 'Fakturan är utfärdad men inte levererad.' })
      await expect(sendRecurringInvoiceByWay(ctx, 'inv-1', 'peppol')).resolves.toEqual({
        kind: 'failed',
        warning:
          'Auto-utskick som e-faktura blev inte bekräftat. Fakturan är utfärdad men inte levererad. Kontrollera fakturan och skicka den manuellt om den inte har gått iväg.',
      })
    },
  )
})
