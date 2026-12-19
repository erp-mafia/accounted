import { describe, expect, it } from 'vitest'
import { avanzaFormat } from '../formats/avanza'

const header = 'Datum;Konto;Typ av transaktion;Värdepapper/beskrivning;Antal;Kurs;Belopp;Courtage;Valuta;ISIN;Resultat'

describe('avanza format: the statement account', () => {
  it('reads a numeric Konto as the account number', () => {
    const csv = [header, '2026-11-16;1234567;Insättning;-;-;-;100,00;-;SEK;-;-'].join('\n')
    expect(avanzaFormat.parse(csv).account?.account_number).toBe('1234567')
  })

  it('reads the depå number the fetch worker tagged onto a name-only account', () => {
    const csv = [header, '2026-11-30;Bolaget Depå (9123456);Utlåningsränta;-;-;-;-0,85;-;SEK;-;-'].join('\n')
    const result = avanzaFormat.parse(csv)
    expect(result.account?.account_number).toBe('9123456')
    expect(result.transactions[0].amount).toBe(-0.85)
  })

  it('does not read digits in an account name as its number', () => {
    const csv = [header, '2026-11-30;Bolaget ISK 2;Insättning;-;-;-;10,00;-;SEK;-;-'].join('\n')
    expect(avanzaFormat.parse(csv).account).toBeNull()
  })

  it('names no account when the file mixes several', () => {
    const csv = [header, '2026-11-16;1234567;Insättning;-;-;-;100,00;-;SEK;-;-', '2026-11-16;7654321;Insättning;-;-;-;5,00;-;SEK;-;-'].join('\n')
    expect(avanzaFormat.parse(csv).account).toBeNull()
  })
})
