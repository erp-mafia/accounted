import { describe, expect, it } from 'vitest'
import { getErrorEntry } from '@/lib/errors/structured-errors'
import {
  peppolAfterIssueMessages,
  peppolRecipientNotReachableMessages,
  peppolRecipientSource,
  peppolSendFailureMessageEn,
  peppolSendFailureMessageSv,
} from '../peppol-send-service'

describe('peppolAfterIssueMessages', () => {
  it.each(['PEPPOL_SUBMISSION_REJECTED_AFTER_ISSUE', 'PEPPOL_SUBMISSION_FAILED_AFTER_ISSUE'])(
    '%s without a verifikat or a reason is the registry text, which holds for every case',
    (code) => {
      const entry = getErrorEntry(code)!
      expect(peppolAfterIssueMessages(code, { invoice_status: 'sent', journal_entry_id: null, reason: null })).toEqual({
        messageSv: entry.message_sv,
        messageEn: entry.message_en,
      })
      // The composed sentence wins over the static one (thrown_message_sv).
      expect(entry.thrown_message_sv).toBe(true)
    },
  )

  it('says booked only when the invoice has its verifikat', () => {
    expect(peppolAfterIssueMessages('PEPPOL_SUBMISSION_FAILED_AFTER_ISSUE', { journal_entry_id: 'je-1' })).toEqual({
      messageSv: 'Fakturan är utfärdad och bokförd, men kunde inte skickas via Peppol just nu. Försök igen om en stund, eller skicka PDF:en via e-post.',
      messageEn: 'The invoice is issued and booked, but could not be sent via Peppol right now. Try again shortly, or send the PDF by email.',
    })
  })

  it('carries the access point\'s reason on a refusal, as one clause', () => {
    const messages = peppolAfterIssueMessages('PEPPOL_SUBMISSION_REJECTED_AFTER_ISSUE', {
      journal_entry_id: 'je-1',
      reason: '  Duplicate Invoice,\n F-1 request rejected!  ',
    })
    expect(messages?.messageSv).toBe(
      'Fakturan är utfärdad och bokförd, men Peppol-operatören tog inte emot den: Duplicate Invoice, F-1 request rejected. Rätta och skicka igen, eller skicka PDF:en via e-post.',
    )
    expect(messages?.messageEn).toBe(
      'The invoice is issued and booked, but the Peppol access point did not accept it: Duplicate Invoice, F-1 request rejected. Correct it and send again, or send the PDF by email.',
    )
  })

  it('answers nothing for any other code', () => {
    expect(peppolAfterIssueMessages('PEPPOL_SUBMISSION_REJECTED', { journal_entry_id: 'je-1' })).toBeNull()
    expect(peppolAfterIssueMessages('PEPPOL_DUPLICATE_INVOICE_NUMBER', undefined)).toBeNull()
  })
})

describe('peppolRecipientNotReachableMessages', () => {
  const NOT_REACHABLE = 'PEPPOL_RECIPIENT_NOT_REACHABLE'

  it("names the card's own Peppol id that was looked up, and the card to check, never the org number", () => {
    const messages = peppolRecipientNotReachableMessages(NOT_REACHABLE, {
      scheme: '0088',
      identifier: '7300010000001',
      reason: 'participant_not_registered',
      recipient_source: 'peppol_id',
    })
    expect(messages).toEqual({
      messageSv: 'Kundens Peppol-id 0088:7300010000001 är inte registrerat för att ta emot e-fakturor via Peppol. Kontrollera Peppol-id:t på kundkortet eller skicka fakturan på annat sätt.',
      messageEn: "The customer's Peppol id 0088:7300010000001 is not registered to receive e-invoices via Peppol. Check the Peppol id on the customer card or deliver the invoice another way.",
    })
    expect(messages?.messageSv).not.toMatch(/organisationsnum/)
    expect(messages?.messageEn).not.toMatch(/organisation number/)
  })

  it('names the org number that was looked up when the card holds no Peppol id', () => {
    expect(peppolRecipientNotReachableMessages(NOT_REACHABLE, {
      scheme: '0007',
      identifier: '5566778899',
      reason: 'document_type_not_supported',
      recipient_source: 'org_number',
    })).toEqual({
      messageSv: 'Kundens organisationsnummer (0007:5566778899) är inte registrerat för att ta emot e-fakturor via Peppol. Kontrollera organisationsnumret eller skicka fakturan på annat sätt.',
      messageEn: "The customer's organisation number (0007:5566778899) is not registered to receive e-invoices via Peppol. Check the organisation number or deliver the invoice another way.",
    })
  })

  it("takes whose number it was from buyerPeppolRecipient, the send confirm's rule", () => {
    expect(peppolRecipientSource({ label: '0088:7300010000001', ownId: true })).toBe('peppol_id')
    expect(peppolRecipientSource({ label: '0007:5566778899', ownId: false })).toBe('org_number')
  })

  it("leaves the registry's sentence for other codes and details without the recipient", () => {
    expect(peppolRecipientNotReachableMessages('PEPPOL_LOOKUP_FAILED', { scheme: '0007', identifier: '5566778899', recipient_source: 'org_number' })).toBeNull()
    expect(peppolRecipientNotReachableMessages(NOT_REACHABLE, { scheme: '0007', identifier: '5566778899' })).toBeNull()
    expect(peppolRecipientNotReachableMessages(NOT_REACHABLE, undefined)).toBeNull()
    expect(getErrorEntry(NOT_REACHABLE)).toMatchObject({ httpStatus: 422, thrown_message_sv: true })
    expect(getErrorEntry(NOT_REACHABLE)?.message_sv).toMatch(/Peppol-id eller organisationsnummer/)
  })

  it('is what the dashboard answers in both languages for the send failure', () => {
    const outcome = {
      ok: false as const,
      code: NOT_REACHABLE,
      details: { scheme: '0088', identifier: '7300010000001', reason: 'participant_not_registered', recipient_source: 'peppol_id' },
    }
    const messages = peppolRecipientNotReachableMessages(outcome.code, outcome.details)
    expect(peppolSendFailureMessageSv(outcome)).toBe(messages?.messageSv)
    expect(peppolSendFailureMessageEn(outcome)).toBe(messages?.messageEn)
    // Any other failure keeps the send's own Swedish.
    expect(peppolSendFailureMessageSv({ ok: false, code: 'VALIDATION_ERROR', messageSv: 'Egen text.' })).toBe('Egen text.')
  })
})
