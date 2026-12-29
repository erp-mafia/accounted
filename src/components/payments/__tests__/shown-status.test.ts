import { describe, expect, it } from 'vitest'
import { createTranslator } from 'next-intl'
import en from '@/messages/en.json'
import sv from '@/messages/sv.json'
import { canCancel, paymentOrderNotes, shownStatus } from '../payment-order-status'

type Order = Parameters<typeof shownStatus>[0] & Parameters<typeof paymentOrderNotes>[1]

const tFor = (locale: 'sv' | 'en') => createTranslator({ locale, messages: locale === 'sv' ? sv : en, namespace: 'bank_payments' }) as unknown as Parameters<typeof paymentOrderNotes>[0]
const order = (overrides: Partial<Order>): Order => ({ status: 'accepted', outcome_unknown_at: null, provider_status_at: null, provider_error_code: null, ...overrides })
/** What the row says in Swedish, and the chip it wears. */
const reads = (overrides: Partial<Order>) => {
  const { labelKey, badge } = shownStatus(order(overrides))
  return [tFor('sv')(labelKey), badge]
}

describe('how a bank payment reads on Betalningar and on its salary run (shownStatus)', () => {
  it.each<[string, Partial<Order>, string, string | null]>([
    ['on its way, in plain text', { status: 'submitted' }, 'I betalning', null],
    ['planned, in plain text', {}, 'Planerad', null],
    ['kept unsigned in a signing that stopped: not I betalning, the bank pays nothing unsigned', { status: 'submitted', signing_stopped: true }, 'Signeringen avbröts', 'warning'],
    ['unsigned in a signing nobody is in', { status: 'submitted', sign_again: true }, 'Väntar på signering', 'warning'],
    ['its outcome unknown, whatever else is said of it', { status: 'submitted', outcome_unknown_at: '2026-12-08T12:35:08Z', signing_stopped: true }, 'Svar saknas från banken', 'warning'],
    ['signed, the bank confirming it', { status: 'awaiting_signature', bank_confirming: true }, 'Banken bekräftar', 'outline'],
    ['signed, and the bank does not find it: neither planned nor being confirmed', { not_found_at_bank: true }, 'Hittas inte hos banken', 'warning'],
    ['the same before the bank has confirmed it', { status: 'awaiting_signature', bank_confirming: true, not_found_at_bank: true }, 'Hittas inte hos banken', 'warning'],
    ['the other signatory at the bank', { status: 'awaiting_second_signer' }, 'Väntar på signering i banken', 'warning'],
    ['the other signatory here', { status: 'awaiting_second_signer', sign_second: true }, 'Väntar på andra firmatecknare', 'warning'],
    ['refused before the bank had it', { status: 'failed' }, 'Misslyckad', 'destructive'],
    ['refused by the bank', { status: 'rejected' }, 'Avvisad av banken', 'destructive'],
  ])('%s', (_name, overrides, label, badge) => {
    expect(reads(overrides)).toEqual([label, badge])
  })
})

describe('why it stands there (paymentOrderNotes)', () => {
  const notes = (locale: 'sv' | 'en', overrides: Partial<Order>) => paymentOrderNotes(tFor(locale), order(overrides))

  it('a payment the bank kept after a BankID it refused says why nobody could sign it', () => {
    const kept = { status: 'submitted', signing_stopped: true, last_signing_failure: { code: 'PSU_OPEN_BANKING_RIGHTS_MISSING', at: '2026-12-21T12:34:15Z' } } as const
    expect(notes('sv', kept)).toEqual(['Inte signerad 2026-12-21: Behörighet saknas för Open Banking. Lägg till tredjepartstjänster (API/Open Banking) i internetbanken.'])
    expect(notes('en', kept)[0]).toContain('Not authorised for Open Banking')
  })

  it('a refused payment gives the bank\'s reason alone: it also says who closed it and why it was never signed', () => {
    const failure = { code: 'SCA_FAILED', at: '2026-12-21T12:34:15Z' }
    expect(notes('sv', { status: 'failed', provider_error_code: 'SWEDBANK_CLEARING_FIVE_DIGITS' })[0]).toContain('Lägg till den femte siffran')
    expect(notes('sv', { status: 'failed', provider_error_code: 'PAYEE_ACCOUNT_TOO_LONG' })[0]).toContain('fler siffror')
    expect(notes('en', { status: 'failed', provider_error_code: 'PAYEE_ACCOUNT_TOO_LONG' })[0]).toContain('more digits')
    expect(notes('sv', { status: 'cancelled', provider_error_code: 'FORMAT_ERROR', cancelled_by: 'at_bank', last_signing_failure: failure })).toHaveLength(1)
    // A code without a text is still better than nothing.
    expect(notes('sv', { status: 'rejected', provider_error_code: 'A_NEW_CODE' })).toEqual(['A_NEW_CODE'])
  })

  it('one the bank does not find says that the money probably leaves and to look first, and only that', () => {
    const quiet = { not_found_at_bank: true, provider_status_at: '2026-01-02T12:00:00Z' } as const
    // An online bank need not show it before its day: an empty list there is no answer yet.
    const look = 'Gör ingen ny betalning på samma belopp innan du har kollat i internetbanken. Syns den inte där före betalningsdagen kan den ändå gå ut.'
    const signed = `Banken hittar inte betalningen, men den går troligen ut ändå. ${look}`
    expect(notes('sv', quiet)).toEqual([signed])
    expect(notes('sv', { ...quiet, status: 'awaiting_signature', bank_confirming: true })).toEqual([signed])
    // Nobody has signed it, as far as is known here.
    expect(notes('sv', { ...quiet, status: 'submitted' })).toEqual([`Banken hittar inte betalningen. Är den signerad går den troligen ut ändå. ${look}`])
    expect(notes('en', quiet)).toEqual([
      'The bank cannot find the payment, but it will probably go out anyway. Do not make a new payment of the same amount before you have looked in the online bank. Even if it does not show there before the payment date, it may still go out.',
    ])
    // Somebody has looked.
    expect(notes('sv', { ...quiet, seen_at_bank_at: '2026-01-04T12:00:00Z' })).toEqual(['Banken hittar inte betalningen, men den fanns i internetbanken 2026-01-04.'])
  })

  it('one that may be signed though the bank calls it unsigned says that it may go out, and not that nobody finished the BankID', () => {
    const beside = { status: 'submitted', maybe_signed: true } as const
    expect(reads(beside)).toEqual(['I betalning', null])
    const said = 'Den här kan vara signerad och gå ut: en annan betalning i samma signering är eller kan vara det.'
    expect(notes('sv', beside)).toEqual([said])
    expect(notes('en', beside)).toEqual(['This one may be signed and go out: another payment in the same signing was signed, or may have been.'])
    // That no end of the BankID was heard here is no news of it: how it ended is what nobody knows.
    const unheard = { last_signing_failure: { code: 'SIGNING_ABANDONED', at: '2026-12-21T12:34:15Z' } } as const
    expect(notes('sv', { ...beside, ...unheard })).toEqual([said])
    expect(notes('sv', { status: 'submitted', not_found_at_bank: true, ...unheard })).toHaveLength(1)
    expect(notes('sv', { status: 'submitted', ...unheard })[0]).toContain('Inte signerad 2026-12-21')
    // A later BankID that the bank refused is.
    expect(notes('sv', { ...beside, last_signing_failure: { code: 'SCA_FAILED', at: '2026-12-21T12:34:15Z' } })).toHaveLength(2)
  })

  it('one the bank does not find or that may be signed can be cancelled: stopped at the bank after all, it never leaves', () => {
    for (const state of [{ not_found_at_bank: true }, { maybe_signed: true }]) {
      expect(canCancel({ status: 'submitted', outcome_unknown_at: null, ...state } as Parameters<typeof canCancel>[0])).toBe(true)
    }
    expect(canCancel({ status: 'submitted', outcome_unknown_at: '2026-12-21T12:34:15Z' })).toBe(false)
  })

  it('a cancelled one says who cancelled it, and one the bank has gone quiet about since when', () => {
    expect(notes('sv', { status: 'cancelled', cancelled_by: 'person' })).toEqual(['Avbröts i Accounted'])
    expect(notes('sv', { status: 'accepted', provider_status_at: '2026-01-02T12:00:00Z' })).toEqual(['Inget svar från banken sedan 2026-01-02'])
    expect(notes('sv', { status: 'accepted', provider_status_at: new Date().toISOString() })).toEqual([])
  })
})
