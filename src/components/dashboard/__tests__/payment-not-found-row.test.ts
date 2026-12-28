/**
 * The Att göra row of payments the bank does not find says that the money has
 * probably left and what to do first, in both languages, for one and for more.
 * So does the row of one that must not be signed: its heading alone never asks
 * for the signature.
 */
import { createTranslator } from 'next-intl'
import { describe, expect, it } from 'vitest'
import en from '@/messages/en.json'
import sv from '@/messages/sv.json'

const row = (locale: 'sv' | 'en', count: number, signed: 'yes' | 'no') => {
  const t = createTranslator({ locale, messages: locale === 'sv' ? sv : en, namespace: 'dashboard' })
  const values = { count, payee: 'Bygg AB', signed }
  return [t('row_payment_unheard_not_found', values), t('row_payment_unheard_not_found_detail', values), t('row_payment_unheard_not_found_hint', values)]
}

describe('the Att göra row of payments the bank does not find', () => {
  it('names the payee of one, says that it probably leaves, and asks for a look in the online bank', () => {
    expect(row('sv', 1, 'yes')).toEqual([
      'Banken hittar inte betalningen till Bygg AB',
      'Den går troligen ut ändå',
      'Gör ingen ny betalning på samma belopp innan du har kollat i internetbanken. Syns den inte där före betalningsdagen kan den ändå gå ut. Välj sedan Hantera under Betalningar och svara om den finns där.',
    ])
    expect(row('en', 1, 'yes')).toEqual([
      'The bank cannot find the payment to Bygg AB',
      'It will probably go out anyway',
      'Do not make a new payment of the same amount before you have looked in the online bank. Even if it does not show there before the payment date, it may still go out. Then choose Settle under Payments and answer whether it is there.',
    ])
  })

  it('counts more than one, and says of unsigned ones only what holds if they were signed', () => {
    expect(row('sv', 3, 'yes').slice(0, 2)).toEqual(['Banken hittar inte 3 betalningar', 'De går troligen ut ändå'])
    expect(row('sv', 1, 'no')[1]).toBe('Är den signerad går den troligen ut ändå')
    expect(row('sv', 3, 'no')[1]).toBe('Är de signerade går de troligen ut ändå')
    expect(row('en', 3, 'no').slice(0, 2)).toEqual(['The bank cannot find 3 payments', 'If they were signed, they will probably go out anyway'])
  })

  it.each([
    ['sv', ['Signera inte betalningen till Bygg AB', 'En annan betalning i samma signering har släppts'], 'Signera inte 2 betalningar', 'heller inte i internetbanken: avbryt betalningen under Betalningar och gör en ny'],
    ['en', ['Do not sign the payment to Bygg AB', 'Another payment in the same signing was let go'], 'Do not sign 2 payments', 'not in the online bank either: cancel the payment under Payments and make a new one'],
  ] as const)('says in its heading that nobody signs one whose signing had another let go (%s)', (locale, one, more, advice) => {
    const t = createTranslator({ locale, messages: locale === 'sv' ? sv : en, namespace: 'dashboard' })
    const values = { count: 1, payee: 'Bygg AB', lost: 'no' }
    expect([t('row_payment_unheard_second_signature_let_go', values), t('row_payment_unheard_second_signature_let_go_detail')]).toEqual(one)
    expect(t('row_payment_unheard_second_signature_let_go', { ...values, count: 2 })).toBe(more)
    expect(t('row_payment_unheard_second_signature_let_go_hint', values)).toContain(advice)
  })

  it('says of one the bank does not find both that nobody signs it and that it is looked for and answered about, never that it is cancelled', () => {
    const hint = (locale: 'sv' | 'en', count: number) =>
      createTranslator({ locale, messages: locale === 'sv' ? sv : en, namespace: 'dashboard' })('row_payment_unheard_second_signature_let_go_hint', { count, payee: 'Bygg AB', lost: 'yes' })
    expect(hint('sv', 1)).toBe(
      'En annan betalning i samma signering har släppts här, och den andra signeringen gäller alla. Signera därför inte, heller inte i internetbanken. Väntar betalningen där, ta bort den. Syns den inte där före betalningsdagen kan den ändå gå ut. Välj sedan Hantera under Betalningar och svara om den finns där.',
    )
    expect(hint('en', 1)).toBe(
      'Another payment in the same signing was let go here, and the second signature covers them all. So do not sign, not in the online bank either. If the payment waits there, remove it. Even if it does not show there before the payment date, it may still go out. Then choose Settle under Payments and answer whether it is there.',
    )
    expect(hint('sv', 2)).toContain('Väntar betalningarna där, ta bort dem.')
    expect(hint('en', 2)).toContain('If the payments wait there, remove them.')
  })

  it('asks no more about one a person has found there: only that nobody signs it and that it is removed', () => {
    const hint = (locale: 'sv' | 'en', count: number) =>
      createTranslator({ locale, messages: locale === 'sv' ? sv : en, namespace: 'dashboard' })('row_payment_unheard_second_signature_let_go_hint', { count, payee: 'Bygg AB', lost: 'seen' })
    expect(hint('sv', 1)).toMatch(/Signera därför inte, heller inte i internetbanken\. Väntar betalningen där, ta bort den\.$/)
    expect(hint('en', 1)).toMatch(/So do not sign, not in the online bank either\. If the payment waits there, remove it\.$/)
    expect(hint('sv', 2)).toMatch(/Väntar betalningarna där, ta bort dem\.$/)
    expect(hint('en', 2)).toMatch(/If the payments wait there, remove them\.$/)
  })

  it('names the button as Betalningar does', () => {
    expect(row('sv', 1, 'yes')[2]).toContain(`Välj sedan ${sv.payments_page.resolve} under`)
    expect(row('en', 1, 'yes')[2]).toContain(`choose ${en.payments_page.resolve} under`)
  })
})
