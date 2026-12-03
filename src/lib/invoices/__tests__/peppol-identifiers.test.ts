import { describe, expect, it } from 'vitest'
import {
  buyerPeppolParticipant,
  CUSTOMER_PEPPOL_ID_MESSAGES,
  CUSTOMER_PEPPOL_SCHEMES,
  isPeppolScheme,
  normalizePeppolIdentifier,
  parseCustomerPeppolId,
} from '@/lib/invoices/peppol-identifiers'

describe('normalizePeppolIdentifier', () => {
  it('reduces a Swedish organisation number (0007) to its ten digits', () => {
    expect(normalizePeppolIdentifier('0007', '5595386219')).toBe('5595386219')
    expect(normalizePeppolIdentifier('0007', '559538-6219')).toBe('5595386219')
    expect(normalizePeppolIdentifier('0007', ' 559538 6219 ')).toBe('5595386219')
    expect(normalizePeppolIdentifier('0007', '165595386219')).toBe('5595386219')
    expect(normalizePeppolIdentifier('0007', '16 559538-6219')).toBe('5595386219')
  })

  it('does not strip a leading 16 unless twelve digits remain', () => {
    expect(normalizePeppolIdentifier('0007', '1655953862')).toBe('1655953862')
    expect(normalizePeppolIdentifier('0007', '1655953862190')).toBe('1655953862190')
  })

  it('only removes whitespace for other schemes', () => {
    expect(normalizePeppolIdentifier('0088', '73 0000 0000 1')).toBe('73000000001')
    expect(normalizePeppolIdentifier('0192', '987 654 321')).toBe('987654321')
    expect(normalizePeppolIdentifier('9915', 'b-AT-1234 ')).toBe('b-AT-1234')
  })

  it('returns an empty string when nothing identifying is left', () => {
    expect(normalizePeppolIdentifier('0007', '--')).toBe('')
    expect(normalizePeppolIdentifier('0088', '   ')).toBe('')
  })
})

describe('isPeppolScheme', () => {
  it('accepts four-digit ICD codes only, whitespace tolerated', () => {
    expect(isPeppolScheme('0007')).toBe(true)
    expect(isPeppolScheme(' 0088 ')).toBe(true)
    expect(isPeppolScheme('SE:ORGNR')).toBe(false)
    expect(isPeppolScheme('07')).toBe(false)
    expect(isPeppolScheme('')).toBe(false)
  })
})

describe('parseCustomerPeppolId', () => {
  it('stores a GLN (0088) as scheme:identifier, whitespace removed', () => {
    expect(parseCustomerPeppolId('0088:7300010000001')).toEqual({
      ok: true,
      peppolId: '0088:7300010000001',
      participant: { scheme: '0088', identifier: '7300010000001' },
    })
    expect(parseCustomerPeppolId(' 0088 : 730 0010 000001 ')).toMatchObject({ ok: true, peppolId: '0088:7300010000001' })
  })

  it('stores an organisationsnummer (0007) as its ten digits', () => {
    for (const written of ['0007:5566778899', '0007:556677-8899', '0007:16556677-8899', '0007: 556677 8899']) {
      expect(parseCustomerPeppolId(written)).toEqual({
        ok: true,
        peppolId: '0007:5566778899',
        participant: { scheme: '0007', identifier: '5566778899' },
      })
    }
  })

  it('takes the other schemes the e-invoicing skill lists, as written without whitespace', () => {
    expect(parseCustomerPeppolId('0192:987 654 321')).toMatchObject({ ok: true, peppolId: '0192:987654321' })
    expect(parseCustomerPeppolId('0204:04011000-1234512345-06')).toMatchObject({
      ok: true,
      peppolId: '0204:04011000-1234512345-06',
    })
    for (const scheme of CUSTOMER_PEPPOL_SCHEMES.filter((code) => code !== '0007' && code !== '0088')) {
      expect(parseCustomerPeppolId(`${scheme}:ABC123`)).toMatchObject({ ok: true, peppolId: `${scheme}:ABC123` })
    }
  })

  it('refuses a value that is not scheme:identifier', () => {
    for (const written of ['', '7300010000001', ':7300010000001', '88:7300010000001', 'GLN:7300010000001', '0088:', '0192:   ']) {
      expect(parseCustomerPeppolId(written), written).toEqual({ ok: false, issue: 'format' })
    }
    expect(parseCustomerPeppolId(`0192:${'9'.repeat(65)}`)).toEqual({ ok: false, issue: 'format' })
  })

  it('refuses a scheme outside the list', () => {
    expect(parseCustomerPeppolId('9999:123')).toEqual({ ok: false, issue: 'scheme' })
    expect(parseCustomerPeppolId('9908:987654321')).toEqual({ ok: false, issue: 'scheme' })
  })

  it('refuses a GLN that is not 13 digits', () => {
    for (const written of ['0088:730001000000', '0088:73000100000012', '0088:730001000000A']) {
      expect(parseCustomerPeppolId(written), written).toEqual({ ok: false, issue: 'gln' })
    }
  })

  it('refuses an invalid organisationsnummer and a personnummer under 0007', () => {
    expect(parseCustomerPeppolId('0007:5566778898')).toEqual({ ok: false, issue: 'org_number' })
    expect(parseCustomerPeppolId('0007:12345')).toEqual({ ok: false, issue: 'org_number' })
    // Synthetic personnummer with a valid check digit.
    expect(parseCustomerPeppolId('0007:800101-1231')).toEqual({ ok: false, issue: 'personal_number' })
  })

  it('has a message in both languages for every refusal', () => {
    for (const messages of Object.values(CUSTOMER_PEPPOL_ID_MESSAGES)) {
      expect(messages.sv.length).toBeGreaterThan(0)
      expect(messages.en.length).toBeGreaterThan(0)
    }
  })
})

describe('buyerPeppolParticipant', () => {
  it("addresses the buyer to the card's own Peppol id when it holds one", () => {
    expect(buyerPeppolParticipant('0088:7300010000001', '5566778899')).toEqual({
      ok: true,
      participant: { scheme: '0088', identifier: '7300010000001' },
    })
  })

  it('addresses the buyer to 0007 and the org number without one', () => {
    for (const none of [null, undefined, '', '  ']) {
      expect(buyerPeppolParticipant(none, '5566778899')).toEqual({
        ok: true,
        participant: { scheme: '0007', identifier: '5566778899' },
      })
    }
  })

  it('refuses a stored id it cannot read instead of falling back to the org number', () => {
    expect(buyerPeppolParticipant('9999:123', '5566778899')).toEqual({ ok: false, issue: 'scheme' })
  })
})
