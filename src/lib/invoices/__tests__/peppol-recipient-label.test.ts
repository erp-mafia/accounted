import { describe, expect, it } from 'vitest'
import { buyerPeppolParticipant, parseCustomerPeppolId } from '@/lib/invoices/peppol-identifiers'
import { buyerPeppolRecipient, buyerPeppolRecipientLabel } from '@/lib/invoices/peppol-recipient-label'

/** What the send addresses for the card, written as the confirm writes it. */
function addressed(peppolId: string | null, orgNumber: string): string | null {
  const recipient = buyerPeppolParticipant(peppolId, orgNumber)
  return recipient.ok ? `${recipient.participant.scheme}:${recipient.participant.identifier}` : null
}

describe('buyerPeppolRecipientLabel', () => {
  it("names the card's own Peppol id, not 0007 and the org number", () => {
    expect(buyerPeppolRecipientLabel({ peppol_id: '0088:7300010000001', org_number: '556677-8899' })).toBe('0088:7300010000001')
  })

  it('names what the send addresses, for every id a card can hold', () => {
    // Stored as parseCustomerPeppolId writes it, the only form a writer stores.
    for (const written of ['0088:730 0010 000001', '0007:556677-8899', '0192: 987654321', '0208:0123456789']) {
      const parsed = parseCustomerPeppolId(written)
      expect(parsed.ok, written).toBe(true)
      if (!parsed.ok) continue
      expect(buyerPeppolRecipientLabel({ peppol_id: parsed.peppolId, org_number: '5566778899' })).toBe(addressed(parsed.peppolId, '5566778899'))
    }
    expect(buyerPeppolRecipientLabel({ peppol_id: null, org_number: '5566778899' })).toBe(addressed(null, '5566778899'))
  })

  it('names 0007 and the ten-digit org number without an own id', () => {
    expect(buyerPeppolRecipientLabel({ peppol_id: null, org_number: '556677-8899' })).toBe('0007:5566778899')
    expect(buyerPeppolRecipientLabel({ peppol_id: '  ', org_number: ' 5566778899 ' })).toBe('0007:5566778899')
  })

  it('shows a stored id the send cannot read as the card holds it, never the org number', () => {
    expect(addressed('9999:123', '5566778899')).toBeNull()
    expect(buyerPeppolRecipientLabel({ peppol_id: ' 9999:123 ', org_number: '5566778899' })).toBe('9999:123')
  })

  it('says the scheme alone when there is neither an id nor an org number', () => {
    expect(buyerPeppolRecipientLabel({ peppol_id: null, org_number: null })).toBe('0007')
    expect(buyerPeppolRecipientLabel(undefined)).toBe('0007')
  })
})

describe('buyerPeppolRecipient', () => {
  it("says whether the recipient is the card's own Peppol id or the org number, with the same label", () => {
    const own = { peppol_id: '0088:7300010000001', org_number: '556677-8899' }
    expect(buyerPeppolRecipient(own)).toEqual({ label: '0088:7300010000001', ownId: true })
    expect(buyerPeppolRecipient(own).label).toBe(buyerPeppolRecipientLabel(own))
    const none = { peppol_id: null, org_number: '556677-8899' }
    expect(buyerPeppolRecipient(none)).toEqual({ label: '0007:5566778899', ownId: false })
    expect(buyerPeppolRecipient(null)).toEqual({ label: '0007', ownId: false })
  })
})
