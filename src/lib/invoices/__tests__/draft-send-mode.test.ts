import { describe, it, expect } from 'vitest'
import {
  DRAFT_SEND_SURFACE,
  draftChannelContext,
  resolveDraftSendFace,
  type DraftChannelFacts,
} from '@/lib/invoices/draft-send-mode'
import { resolveEffectiveChannel } from '@/lib/invoices/editor/channel'
import { sendOrderForCustomer } from '@/lib/invoices/send-order'

/** A Swedish company the e-faktura and the mailboxes can address (fails no check digit). */
const BUSINESS = {
  customer_type: 'swedish_business',
  org_number: '442005-9208',
  personal_number: null,
  email: 'ekonomi@example.se',
}

function facts(overrides: Partial<DraftChannelFacts> = {}): DraftChannelFacts {
  return {
    canEmail: true,
    isSandbox: false,
    isCreditNote: false,
    currency: 'SEK',
    customer: BUSINESS,
    peppolTransportAvailable: true,
    peppolAccess: { send_enabled: true, remaining_sends: 5 },
    mailboxOptions: [
      { provider: 'kivra', available: true },
      { provider: 'billo', available: true },
    ],
    ...overrides,
  }
}

function face(
  overrides: Partial<DraftChannelFacts> = {},
  card: unknown = null,
  remembered: string | null = null,
  companyOrder: unknown = null,
) {
  return resolveDraftSendFace({ context: draftChannelContext(facts(overrides)), customerWay: card, companyOrder, remembered })
}

describe('draftChannelContext', () => {
  it('lists what the page read: Peppol from the access, each mailbox the invoice can go to', () => {
    const context = draftChannelContext(facts({ mailboxOptions: [{ provider: 'kivra', available: true }] }))
    expect(context.documentType).toBe('invoice')
    expect(context.customerSelected).toBe(true)
    expect(context.customerEmail).toBe('ekonomi@example.se')
    expect(context.peppol).toEqual({ available: true, reason: null })
    expect(context.mailboxReady).toEqual({ kivra: true, billo: false })
  })

  it('lists no Peppol without the transport or the grant, and a used-up month as blocked', () => {
    expect(draftChannelContext(facts({ peppolTransportAvailable: false })).peppol).toBeNull()
    expect(draftChannelContext(facts({ peppolAccess: { send_enabled: false, remaining_sends: 5 } })).peppol).toBeNull()
    expect(draftChannelContext(facts({ peppolAccess: null })).peppol).toBeNull()
    expect(draftChannelContext(facts({ peppolAccess: { send_enabled: true, remaining_sends: 0 } })).peppol).toEqual({
      available: false,
      reason: 'peppol_send_limit',
    })
  })

  it('lists no Peppol and no mailbox on a credit note', () => {
    const context = draftChannelContext(facts({ isCreditNote: true, mailboxOptions: [] }))
    expect(context.peppol).toBeNull()
    expect(context.mailboxReady).toEqual({ kivra: false, billo: false })
  })
})

describe('resolveDraftSendFace: the customer card decides the face', () => {
  it.each(['kivra', 'billo', 'peppol', 'email'] as const)('a card set to %s gets that way on the face', (way) => {
    expect(face({}, way).face).toBe(way)
  })

  it('a card that names nothing gets e-post, as the editor', () => {
    expect(face().face).toBe('email')
  })

  it('a card that names nothing and a customer without an address gets "markera som skickad"', () => {
    expect(face({ customer: { ...BUSINESS, email: null } }).face).toBe('manual')
  })

  it('is the editor primary channel for the same facts (resolveEffectiveChannel over sendOrderForCustomer)', () => {
    for (const card of [null, 'kivra', 'billo', 'peppol', 'email']) {
      for (const order of [null, ['peppol', 'email'], ['kivra', 'email']]) {
        const context = draftChannelContext(facts())
        const editor = resolveEffectiveChannel(null, context, sendOrderForCustomer(card, order))
        expect(resolveDraftSendFace({ context, customerWay: card, companyOrder: order, remembered: null }).face).toBe(editor)
      }
    }
  })

  it('follows the company order where the card names nothing', () => {
    expect(face({}, null, null, ['peppol', 'email']).face).toBe('peppol')
  })
})

describe('resolveDraftSendFace: a blocked way is never on the face', () => {
  it('a card set to Kivra that the invoice cannot use falls back to e-post', () => {
    expect(face({ mailboxOptions: [{ provider: 'kivra', available: false }] }, 'kivra').face).toBe('email')
  })

  it('a card set to Peppol with the month used up falls back, and the menu says why', () => {
    const result = face({ peppolAccess: { send_enabled: true, remaining_sends: 0 } }, 'peppol')
    expect(result.face).toBe('email')
    expect(result.options.find((option) => option.channel === 'peppol')).toEqual({
      channel: 'peppol',
      available: false,
      reason: 'peppol_send_limit',
    })
  })

  it('e-post in the sandbox or past the free emails is listed blocked with its reason', () => {
    expect(face({ isSandbox: true }).options[0]).toEqual({ channel: 'email', available: false, reason: 'sandbox' })
    expect(face({ canEmail: false }).options[0]).toEqual({ channel: 'email', available: false, reason: 'free_emails_sent' })
    expect(face({ canEmail: false }).face).toBe('manual')
  })
})

describe('resolveDraftSendFace: the last mode used', () => {
  it('is kept under its own split-button key', () => {
    expect(DRAFT_SEND_SURFACE).toBe('invoice_draft_send')
  })

  it('takes the face where the card names nothing', () => {
    expect(face({}, null, 'manual').face).toBe('manual')
    expect(face({}, null, 'kivra').face).toBe('kivra')
    expect(face({}, null, 'create').face).toBe('create')
  })

  it('never overrides a block: a remembered e-post to a customer without an address falls back', () => {
    expect(face({ customer: { ...BUSINESS, email: null } }, null, 'email').face).toBe('manual')
    expect(face({ peppolTransportAvailable: false }, null, 'peppol').face).toBe('email')
  })

  it('gives way to the card where the card names a way the invoice can use', () => {
    expect(face({}, 'kivra', 'manual').face).toBe('kivra')
    expect(face({}, 'peppol', 'create').face).toBe('peppol')
  })

  it('takes the face again when the card names a way the invoice cannot use', () => {
    expect(face({ mailboxOptions: [] }, 'kivra', 'manual').face).toBe('manual')
  })

  it('ignores a stored value that is no mode', () => {
    expect(face({}, null, 'fax').face).toBe('email')
    expect(face({}, null, null).face).toBe('email')
  })
})
