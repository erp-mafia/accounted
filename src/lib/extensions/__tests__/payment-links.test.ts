import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { extensionRegistry } from '@/lib/extensions/registry'
import {
  maybeCreatePaymentLinkForInvoice,
  applyPaymentLinkToInvoice,
  renewPaymentLinkOfEarlierTry,
} from '@/lib/extensions/payment-links'
import { makeInvoice } from '@/tests/helpers'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { Invoice } from '@/types'

const log = { warn: vi.fn() }

// The bridge reads company_settings.invoice_payment_links_enabled before
// calling the provider: `enabled: null` models a missing settings row.
function settingsChain(enabled: boolean | null) {
  const maybeSingle = vi.fn().mockResolvedValue({
    data: enabled === null ? null : { invoice_payment_links_enabled: enabled },
    error: null,
  })
  const eq = vi.fn().mockReturnValue({ maybeSingle })
  return { select: vi.fn().mockReturnValue({ eq }) }
}

function mockClient(enabled: boolean | null = true) {
  const from = vi.fn((table: string) => {
    if (table === 'company_settings') return settingsChain(enabled)
    throw new Error(`unexpected table ${table}`)
  })
  return { client: { from } as unknown as SupabaseClient, from }
}

function eligibleInvoice(overrides: Partial<Invoice> = {}): Invoice {
  return makeInvoice({
    payment_link_url: null,
    document_type: 'invoice',
    credited_invoice_id: null,
    ...overrides,
  })
}

function registerProvider(create: (...args: unknown[]) => Promise<unknown>) {
  extensionRegistry.register({
    id: 'fake-psp',
    name: 'Fake PSP',
    version: '1.0.0',
    services: { createInvoicePaymentLink: create as (...args: unknown[]) => Promise<unknown> },
  })
}

describe('maybeCreatePaymentLinkForInvoice', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  afterEach(() => {
    extensionRegistry.unregister('fake-psp')
  })

  it('returns null when no provider extension is registered', async () => {
    const { client, from } = mockClient()
    const result = await maybeCreatePaymentLinkForInvoice(
      client, 'company-1', 'user-1', eligibleInvoice(), log,
    )
    expect(result).toBeNull()
    // Without a provider the settings query never runs (core build stays DB-free).
    expect(from).not.toHaveBeenCalled()
  })

  it.each([
    ['a manually pasted link exists', { payment_link_url: 'https://buy.stripe.com/x' }],
    ['the per-invoice toggle is off', { payment_link_auto: false }],
    ['the document is a proforma', { document_type: 'proforma' as const }],
    ['the document is a credit note', { credited_invoice_id: 'orig-1' }],
    ['the document is a credit note imported without a link', { total: -500 }],
  ])('skips the provider when %s', async (_label, overrides) => {
    const create = vi.fn()
    registerProvider(create)
    const result = await maybeCreatePaymentLinkForInvoice(
      mockClient().client, 'company-1', 'user-1',
      eligibleInvoice(overrides as Partial<Invoice>), log,
    )
    expect(result).toBeNull()
    expect(create).not.toHaveBeenCalled()
  })

  it('skips the provider when the company has not enabled payment links', async () => {
    const create = vi.fn()
    registerProvider(create)
    const result = await maybeCreatePaymentLinkForInvoice(
      mockClient(false).client, 'company-1', 'user-1', eligibleInvoice(), log,
    )
    expect(result).toBeNull()
    expect(create).not.toHaveBeenCalled()
  })

  it('treats a missing settings row as disabled', async () => {
    const create = vi.fn()
    registerProvider(create)
    const result = await maybeCreatePaymentLinkForInvoice(
      mockClient(null).client, 'company-1', 'user-1', eligibleInvoice(), log,
    )
    expect(result).toBeNull()
    expect(create).not.toHaveBeenCalled()
  })

  it('fails closed (no link, no throw) when the settings read throws', async () => {
    const create = vi.fn()
    registerProvider(create)
    const broken = {
      from: vi.fn(() => {
        throw new Error('db down')
      }),
    } as unknown as SupabaseClient
    const result = await maybeCreatePaymentLinkForInvoice(
      broken, 'company-1', 'user-1', eligibleInvoice(), log,
    )
    expect(result).toBeNull()
    expect(create).not.toHaveBeenCalled()
  })

  it('returns the provider link on success', async () => {
    const create = vi.fn().mockResolvedValue({
      url: 'https://buy.stripe.com/test_abc',
      externalId: 'plink_1',
    })
    registerProvider(create)
    const { client } = mockClient()
    const invoice = eligibleInvoice()
    const result = await maybeCreatePaymentLinkForInvoice(
      client, 'company-1', 'user-1', invoice, log,
    )
    expect(result).toEqual({
      ok: true,
      url: 'https://buy.stripe.com/test_abc',
      externalId: 'plink_1',
    })
    expect(create).toHaveBeenCalledWith(client, 'company-1', 'user-1', invoice)
  })

  it('treats a provider null (not eligible) as no link', async () => {
    registerProvider(vi.fn().mockResolvedValue(null))
    const result = await maybeCreatePaymentLinkForInvoice(
      mockClient().client, 'company-1', 'user-1', eligibleInvoice(), log,
    )
    expect(result).toBeNull()
  })

  it('never throws: a provider failure becomes { ok: false, reason }', async () => {
    registerProvider(vi.fn().mockRejectedValue(new Error('stripe down')))
    const result = await maybeCreatePaymentLinkForInvoice(
      mockClient().client, 'company-1', 'user-1', eligibleInvoice(), log,
    )
    expect(result).toEqual({ ok: false, reason: 'stripe down' })
    expect(log.warn).toHaveBeenCalled()
  })

  it('waits ten seconds for a provider that does not answer, then goes without a link', async () => {
    vi.useFakeTimers()
    try {
      registerProvider(() => new Promise(() => {}))
      const settled = vi.fn()
      void maybeCreatePaymentLinkForInvoice(
        mockClient().client, 'company-1', 'user-1', eligibleInvoice(), log,
      ).then(settled)

      await vi.advanceTimersByTimeAsync(9_999)
      expect(settled).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect(settled).toHaveBeenCalledWith({ ok: false, reason: expect.any(String) })
      expect(log.warn).toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('applyPaymentLinkToInvoice', () => {
  function mockPersist(error: { message: string } | null, enabled: boolean = true) {
    const written = { select: vi.fn().mockResolvedValue({ data: error ? null : [{ id: 'inv-1' }], error }) }
    const eqCompany = vi.fn().mockReturnValue({ eq: vi.fn().mockReturnValue({ is: vi.fn().mockReturnValue(written) }) })
    const eqId = vi.fn().mockReturnValue({ eq: eqCompany })
    const update = vi.fn().mockReturnValue({ eq: eqId })
    const from = vi.fn((table: string) => {
      if (table === 'company_settings') return settingsChain(enabled)
      return { update }
    })
    return { client: { from } as unknown as SupabaseClient, from, update, eqId, eqCompany }
  }

  /** A stored row the link is written to: the write lands only when every filter matches it. */
  function mockStored(row: Record<string, unknown>, error: { message: string } | null = null) {
    const update = vi.fn((values: Record<string, unknown>) => {
      const filters: Array<[string, unknown]> = []
      const filter = (column: string, value: unknown) => {
        filters.push([column, value])
        return chain
      }
      const chain = {
        eq: filter,
        is: filter,
        select: async () => {
          if (error) return { data: null, error }
          const hit = filters.every(([column, value]) => row[column] === value)
          if (hit) Object.assign(row, values)
          return { data: hit ? [{ id: row.id }] : [], error: null }
        },
      }
      return chain
    })
    const from = (table: string) => (table === 'company_settings' ? settingsChain(true) : { update })
    return { client: { from } as unknown as SupabaseClient, update, row }
  }

  beforeEach(() => {
    vi.clearAllMocks()
  })

  afterEach(() => {
    extensionRegistry.unregister('fake-psp')
  })

  it('is a no-op when no provider is registered', async () => {
    const persist = mockPersist(null)
    const invoice = eligibleInvoice()
    const result = await applyPaymentLinkToInvoice(
      persist.client, 'company-1', 'user-1', invoice, log,
    )
    expect(result).toEqual({ failure: null })
    expect(persist.from).not.toHaveBeenCalled()
    expect(invoice.payment_link_url).toBeNull()
  })

  it('is a no-op when the company has not enabled payment links', async () => {
    const create = vi.fn()
    registerProvider(create)
    const persist = mockPersist(null, false)
    const invoice = eligibleInvoice()
    const result = await applyPaymentLinkToInvoice(
      persist.client, 'company-1', 'user-1', invoice, log,
    )
    expect(result).toEqual({ failure: null })
    expect(create).not.toHaveBeenCalled()
    expect(persist.update).not.toHaveBeenCalled()
    expect(invoice.payment_link_url).toBeNull()
  })

  it('persists the link, then mirrors it onto the invoice object', async () => {
    registerProvider(vi.fn().mockResolvedValue({
      url: 'https://buy.stripe.com/test_abc',
      externalId: 'plink_1',
    }))
    const persist = mockPersist(null)
    const invoice = eligibleInvoice()
    const result = await applyPaymentLinkToInvoice(
      persist.client, 'company-1', 'user-1', invoice, log,
    )
    expect(result).toEqual({ failure: null })
    expect(persist.update).toHaveBeenCalledWith({
      payment_link_url: 'https://buy.stripe.com/test_abc',
      stripe_payment_link_id: 'plink_1',
    })
    expect(persist.eqId).toHaveBeenCalledWith('id', invoice.id)
    expect(persist.eqCompany).toHaveBeenCalledWith('company_id', 'company-1')
    expect(invoice.payment_link_url).toBe('https://buy.stripe.com/test_abc')
    expect(invoice.stripe_payment_link_id).toBe('plink_1')
  })

  it('saves the first link on a draft that has none', async () => {
    registerProvider(vi.fn().mockResolvedValue({ url: 'https://buy.stripe.com/test_abc', externalId: 'plink_1' }))
    const made = { payment_link_url: 'https://buy.stripe.com/test_abc', stripe_payment_link_id: 'plink_1' }
    const stored = mockStored({ id: 'inv-1', company_id: 'company-1', status: 'draft', payment_link_url: null, stripe_payment_link_id: null })
    const invoice = eligibleInvoice({ id: 'inv-1', status: 'draft' })
    expect(await applyPaymentLinkToInvoice(stored.client, 'company-1', 'user-1', invoice, log)).toEqual({ failure: null })
    expect(stored.row).toMatchObject(made)
    expect(invoice).toMatchObject(made)
  })

  it.each([
    ['somebody pasted a link of their own', { payment_link_url: 'https://pay.example/own' }],
    ['another send issued the invoice', { status: 'sent' }],
  ])('leaves the invoice as it is stored when %s while the link was made', async (_label, now) => {
    registerProvider(vi.fn().mockResolvedValue({ url: 'https://buy.stripe.com/test_abc', externalId: 'plink_1' }))
    const stored = mockStored({ id: 'inv-1', company_id: 'company-1', status: 'draft', payment_link_url: null, stripe_payment_link_id: null, ...now })
    const before = { ...stored.row }
    const invoice = eligibleInvoice({ id: 'inv-1', status: 'draft' })
    const result = await applyPaymentLinkToInvoice(stored.client, 'company-1', 'user-1', invoice, log)
    expect(result).toEqual({ failure: 'the draft no longer has the link that was read' })
    expect(stored.row).toEqual(before)
    expect(invoice.payment_link_url).toBeNull()
  })

  describe('a draft that holds the link of an earlier try', () => {
    const OLD = { payment_link_url: 'https://buy.stripe.com/for_1250', stripe_payment_link_id: 'plink_1250' }
    const NEW = { payment_link_url: 'https://buy.stripe.com/for_2500', stripe_payment_link_id: 'plink_2500' }
    const GONE = { payment_link_url: null, stripe_payment_link_id: null }
    const heldDraft = (overrides: Partial<Invoice> = {}) => eligibleInvoice({ id: 'inv-1', status: 'draft', total: 2500, ...OLD, ...overrides })

    const storedDraft = (overrides: Record<string, unknown> = {}) =>
      mockStored({ id: 'inv-1', company_id: 'company-1', status: 'draft', ...OLD, ...overrides })

    it('gets one for what it comes to now', async () => {
      const create = vi.fn().mockResolvedValue({ url: NEW.payment_link_url, externalId: NEW.stripe_payment_link_id })
      registerProvider(create)
      const stored = storedDraft()
      const invoice = heldDraft()
      const result = await applyPaymentLinkToInvoice(stored.client, 'company-1', 'user-1', invoice, log)
      expect(result).toEqual({ failure: null })
      expect(create).toHaveBeenCalledOnce()
      expect(stored.row).toMatchObject(NEW)
      expect(invoice).toMatchObject(NEW)
    })

    it.each([
      ['the provider declines', () => vi.fn().mockResolvedValue(null), 'no payment link for the amount as it is now'],
      ['the provider fails', () => vi.fn().mockRejectedValue(new Error('stripe down')), 'stripe down'],
    ])('goes without a link, and says so, when %s: the old one may ask for the wrong amount', async (_label, create, failure) => {
      registerProvider(create())
      const stored = storedDraft()
      const invoice = heldDraft()
      const result = await applyPaymentLinkToInvoice(stored.client, 'company-1', 'user-1', invoice, log)
      expect(result).toEqual({ failure })
      expect(stored.row).toMatchObject(GONE)
      expect(invoice).toMatchObject(GONE)
    })

    it('goes without a link when the new one cannot be saved', async () => {
      registerProvider(vi.fn().mockResolvedValue({ url: NEW.payment_link_url, externalId: NEW.stripe_payment_link_id }))
      const stored = mockStored({}, { message: 'row is locked' })
      const invoice = heldDraft()
      const result = await applyPaymentLinkToInvoice(stored.client, 'company-1', 'user-1', invoice, log)
      expect(result).toEqual({ failure: 'row is locked' })
      expect(invoice).toMatchObject(GONE)
    })

    it.each([
      ['another send issued the invoice meanwhile, with the same link', { status: 'sent' }],
      ['another send gave it another link meanwhile', { stripe_payment_link_id: 'plink_other', payment_link_url: 'https://buy.stripe.com/other' }],
      ['somebody pasted a link of their own meanwhile', { stripe_payment_link_id: null, payment_link_url: 'https://pay.example/own' }],
    ])('leaves the stored link alone when %s', async (_label, now) => {
      for (const create of [
        vi.fn().mockResolvedValue({ url: NEW.payment_link_url, externalId: NEW.stripe_payment_link_id }),
        vi.fn().mockRejectedValue(new Error('stripe down')),
      ]) {
        extensionRegistry.unregister('fake-psp')
        registerProvider(create)
        const stored = storedDraft(now)
        const before = { ...stored.row }
        const invoice = heldDraft()
        const result = await applyPaymentLinkToInvoice(stored.client, 'company-1', 'user-1', invoice, log)
        expect(result).toEqual({ failure: 'the draft no longer has the link that was read' })
        expect(stored.row).toEqual(before)
        expect(invoice).toMatchObject(GONE)
      }
    })

    it('is renewed by the doors that make no link of their own, which answer with what failed', async () => {
      registerProvider(vi.fn().mockResolvedValue({ url: NEW.payment_link_url, externalId: NEW.stripe_payment_link_id }))
      const stored = storedDraft()
      const invoice = heldDraft()
      expect(await renewPaymentLinkOfEarlierTry(stored.client, 'company-1', 'user-1', invoice, log)).toEqual([])
      expect(invoice).toMatchObject(NEW)

      extensionRegistry.unregister('fake-psp')
      registerProvider(vi.fn().mockRejectedValue(new Error('stripe down')))
      expect(await renewPaymentLinkOfEarlierTry(storedDraft().client, 'company-1', 'user-1', heldDraft(), log)).toEqual([
        { step: 'payment_link', reason: 'Betalningslänken kunde inte förnyas. Fakturan utfärdades utan betalningslänk.' },
      ])
    })

    it('those doors make no link for a draft without one', async () => {
      const create = vi.fn()
      registerProvider(create)
      const stored = storedDraft(GONE)
      expect(await renewPaymentLinkOfEarlierTry(stored.client, 'company-1', 'user-1', heldDraft(GONE), log)).toEqual([])
      expect(create).not.toHaveBeenCalled()
      expect(stored.update).not.toHaveBeenCalled()
    })

    it.each([
      ['an issued invoice: its link is out with the customer', { status: 'sent' as const }],
      ['a link pasted by hand', { stripe_payment_link_id: null }],
      ['the link of an invoice whose automatic links are turned off', { payment_link_auto: false }],
    ])('does not touch %s', async (_label, overrides) => {
      const create = vi.fn()
      registerProvider(create)
      const persist = mockPersist(null)
      const invoice = heldDraft(overrides)
      const result = await applyPaymentLinkToInvoice(persist.client, 'company-1', 'user-1', invoice, log)
      expect(result).toEqual({ failure: null })
      expect(create).not.toHaveBeenCalled()
      expect(persist.update).not.toHaveBeenCalled()
      expect(invoice.payment_link_url).toBe(OLD.payment_link_url)
    })
  })

  it('persist failure returns { failure } and does NOT mutate the invoice', async () => {
    registerProvider(vi.fn().mockResolvedValue({
      url: 'https://buy.stripe.com/test_abc',
      externalId: 'plink_1',
    }))
    const persist = mockPersist({ message: 'row is locked' })
    const invoice = eligibleInvoice()
    const result = await applyPaymentLinkToInvoice(
      persist.client, 'company-1', 'user-1', invoice, log,
      { logPrefix: 'invoices.send: ', logContext: { invoiceId: invoice.id } },
    )
    expect(result).toEqual({ failure: 'row is locked' })
    expect(invoice.payment_link_url).toBeNull()
    expect(invoice.stripe_payment_link_id).toBeUndefined()
    expect(log.warn).toHaveBeenCalledWith(
      'invoices.send: payment link created but not persisted; left out',
      { invoiceId: invoice.id, err: { message: 'row is locked' } },
    )
  })

  it('provider failure returns { failure: reason } without touching the DB', async () => {
    registerProvider(vi.fn().mockRejectedValue(new Error('stripe down')))
    const persist = mockPersist(null)
    const invoice = eligibleInvoice()
    const result = await applyPaymentLinkToInvoice(
      persist.client, 'company-1', 'user-1', invoice, log,
    )
    expect(result).toEqual({ failure: 'stripe down' })
    expect(persist.update).not.toHaveBeenCalled()
    expect(invoice.payment_link_url).toBeNull()
  })

  it('passes the invoiceNumber override to the provider without mutating the invoice', async () => {
    const create = vi.fn().mockResolvedValue({
      url: 'https://buy.stripe.com/test_abc',
      externalId: 'plink_1',
    })
    registerProvider(create)
    const persist = mockPersist(null)
    const invoice = eligibleInvoice({ invoice_number: null })
    await applyPaymentLinkToInvoice(
      persist.client, 'company-1', 'user-1', invoice, log,
      { invoiceNumber: 'F-2026-0042' },
    )
    expect(create).toHaveBeenCalledWith(
      persist.client,
      'company-1',
      'user-1',
      expect.objectContaining({ invoice_number: 'F-2026-0042' }),
    )
    expect(invoice.invoice_number).toBeNull()
  })
})
