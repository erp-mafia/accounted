import { describe, expect, it } from 'vitest'
import { createTranslator } from 'next-intl'
import sv from '@/messages/sv.json'
import en from '@/messages/en.json'
import { filingGapList, filingGaps, KU20_GAP_KEYS, KU20_PARTICULARS_CODES, KU31_GAP_KEYS, type FilingIssue } from '../filing-gaps'

const issue = (code: string, message_sv = `${code} text.`, party_id?: string): FilingIssue => ({ code, message_sv, ...(party_id ? { party_id } : {}) })

function sentence(locale: 'sv' | 'en', namespace: 'bolaget_capital' | 'bolaget_owner_tax', lead: string, issues: FilingIssue[], keys: Record<string, string>, counts?: Record<string, number>) {
  // Keys are read at runtime here, so the translator is called with plain strings.
  const t = createTranslator({ locale, messages: locale === 'sv' ? sv : en, namespace }) as unknown as (key: string, values?: Record<string, string | number>) => string
  return t(lead, { list: filingGapList(filingGaps(issues, keys, 2026, counts), (key, values) => t(key, values), locale) })
}

describe('filingGaps', () => {
  it('groups rows of one code into one item with their count, in the order the server gives them', () => {
    const gaps = filingGaps(
      [issue('KU31_PERSONNUMMER_MISSING', 'A.', 'p1'), issue('KU31_FAMANS_UNANSWERED'), issue('KU31_PERSONNUMMER_MISSING', 'B.', 'p2'), issue('KU31_CONTACT_MISSING')],
      KU31_GAP_KEYS,
      2026,
    )
    expect(gaps.map((g) => [g.key, g.values.count])).toEqual([
      ['blocker_personnummer_missing', 2],
      ['blocker_famans_unanswered', 1],
      ['blocker_contact_missing', 1],
    ])
  })

  it('takes a count the server gives in one row', () => {
    const [gap] = filingGaps([issue('KU31_UNBOOKED_DIVIDEND')], KU31_GAP_KEYS, 2026, { KU31_UNBOOKED_DIVIDEND: 3 })
    expect(gap.values).toEqual({ year: 2026, count: 3 })
  })

  it('counts the payouts in the ledger without recipients the same way', () => {
    const [gap] = filingGaps([issue('KU31_LEDGER_PAYOUT')], KU31_GAP_KEYS, 2026, { KU31_LEDGER_PAYOUT: 2 })
    expect(gap).toMatchObject({ key: 'blocker_ledger_payout', values: { year: 2026, count: 2 } })
  })

  it("keeps the server's sentence, without its full stop, for a code without a key", () => {
    expect(filingGaps([issue('KU31_NEW_CHECK', 'Något nytt saknas.'), issue('KU31_NEW_CHECK', 'Något nytt saknas.')], KU31_GAP_KEYS, 2026)).toEqual([
      { key: null, values: { year: 2026, count: 1 }, text: 'Något nytt saknas' },
    ])
  })
})

describe('the KU31 and KU20 attention sentence', () => {
  it('is one sentence listing what is missing', () => {
    const issues = [issue('KU31_PERSONNUMMER_MISSING', 'A.', 'p1'), issue('KU31_PERSONNUMMER_MISSING', 'B.', 'p2'), issue('KU31_FAMANS_UNANSWERED'), issue('KU31_CONTACT_MISSING')]
    expect(sentence('sv', 'bolaget_capital', 'ku31_blocked', issues, KU31_GAP_KEYS)).toBe(
      'KU31 kan inte skapas ännu: 2 ägare saknar personnummer, frågan om fåmansföretag är obesvarad och kontaktperson saknas.',
    )
    expect(sentence('en', 'bolaget_capital', 'ku31_blocked', issues, KU31_GAP_KEYS)).toBe(
      'KU31 cannot be made yet: 2 owners have no personnummer, the close company question is unanswered, and the contact person is missing.',
    )
  })

  it('says one item without a list', () => {
    expect(sentence('sv', 'bolaget_owner_tax', 'ku20_blocked', [issue('KU20_CONTACT_MISSING')], KU20_GAP_KEYS)).toBe('KU20 kan inte skapas ännu: kontaktperson saknas.')
  })

  it('names what the KU31 file leaves out when nothing blocks it: a minskning för återbetalning registered in the year', () => {
    const issues = [issue('KU31_REPAYMENT_NOT_INCLUDED')]
    expect(sentence('sv', 'bolaget_capital', 'ku31_check', issues, KU31_GAP_KEYS)).toBe(
      'Kontrollera det här innan KU31 lämnas: en minskning av aktiekapitalet för återbetalning registrerad 2026 finns inte med (KU31 eller KU32 för den lämnar du själv).',
    )
    expect(sentence('en', 'bolaget_capital', 'ku31_check', issues, KU31_GAP_KEYS)).toBe(
      'Check before KU31 is filed: a reduction of share capital for repayment registered in 2026 is not included (you file KU31 or KU32 for it yourself).',
    )
  })

  it('names the verifikat and the amount of a dividend only the ledger has, unpaid when the year ended', () => {
    const unpaid = { ...issue('KU31_UNPAID_DIVIDEND'), vouchers: 'A31 (2026-12-10)', amount: 60_000 }
    expect(sentence('sv', 'bolaget_capital', 'ku31_check', [unpaid], KU31_GAP_KEYS).replace(/\s/g, ' ')).toBe(
      'Kontrollera det här innan KU31 lämnas: 60 000 kr av den utdelning som är bokförd som beslutad i verifikat A31 (2026-12-10) var inte utbetalt när 2026 tog slut och hör inte till någon utdelning i registret för 2026 (kunde pengarna tas ut 2026 anger du på utbetalningen vem som fick dem, med dagen då utdelningen beslutades och en betalningsdag 2026, eller räknar med dem för hand om de inte är utbetalda ännu).',
    )
    expect(sentence('en', 'bolaget_capital', 'ku31_check', [unpaid], KU31_GAP_KEYS)).toBe(
      'Check before KU31 is filed: SEK 60,000 of the dividend booked as decided in voucher A31 (2026-12-10) was unpaid when 2026 ended and belongs to no dividend the register has for 2026 (if the money could be drawn in 2026, give who received it on the payout, with the day it was decided and a payment day in 2026, or include it by hand if it is not paid yet).',
    )
  })

  it.each([
    ['sv', 'bolaget_capital', KU31_GAP_KEYS],
    ['en', 'bolaget_capital', KU31_GAP_KEYS],
    ['sv', 'bolaget_owner_tax', KU20_GAP_KEYS],
    ['en', 'bolaget_owner_tax', KU20_GAP_KEYS],
  ] as const)('has a list item for every code in %s %s', (locale, namespace, keys) => {
    const messages = (locale === 'sv' ? sv : en) as unknown as Record<string, Record<string, unknown>>
    for (const key of Object.values(keys)) {
      expect(typeof messages[namespace][key], key).toBe('string')
      expect(messages[namespace][key] as string, key).not.toMatch(/\.$/)
    }
    for (const lead of namespace === 'bolaget_capital' ? ['ku31_blocked', 'ku31_check'] : ['ku20_blocked', 'ku20_check']) {
      expect(messages[namespace][lead], lead).toMatch(/\{list\}\.$/)
    }
  })
})

describe('KU20_PARTICULARS_CODES', () => {
  it("holds the codes about one recipient's own particulars, which the recipient's row completes, and no figure", () => {
    for (const code of ['KU20_PERSONNUMMER_MISSING', 'KU20_NAME_ABROAD_MISSING', 'KU20_ADDRESS_ABROAD_MISSING', 'KU20_COUNTRY_INVALID', 'KU20_TIN_MISSING', 'KU20_TIN_COUNTRY_MISSING', 'KU20_PERSON_DETAILS_MISSING']) {
      expect(KU20_PARTICULARS_CODES.has(code)).toBe(true)
    }
    for (const code of ['KU20_WITHHOLDING_EXPECTED', 'KU20_CONTACT_MISSING', 'KU20_FAMANS_UNKNOWN', 'KU20_NO_RECIPIENTS']) {
      expect(KU20_PARTICULARS_CODES.has(code)).toBe(false)
    }
  })
})
