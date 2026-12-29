import { describe, it, expect } from 'vitest'
import type { Invoice, InvoiceItem } from '@/types'
import { makeInvoice } from '@/tests/helpers'
import { encryptPersonnummer } from '@/lib/salary/personnummer'
import { proposeSendLines } from '@/lib/bookkeeping/propose-send-lines'
import { computeLineDeductions } from '@/lib/bookkeeping/rot-rut-rules'
import {
  begaranHours,
  buildRotRutFile,
  checkClaimBuyer,
  evaluateInvoiceForFile,
  isPastRequestDeadline,
  normalizeBrfOrgNr,
  paidToKassaAccount,
  type HusFileItem,
} from '@/lib/invoices/rot-rut-file'
import { luhnCheckDigit } from '@/lib/bankgiro/luhn'
import { roundOre } from '@/lib/money'

// Personnummer from Skatteverket's official example files (synthetic test
// identities published by the agency: never real people).
const PNR_A = '198406012388'
const PNR_B = '199604102393'

const TODAY = '2026-07-02'

function makeItem(overrides: Partial<InvoiceItem> = {}): InvoiceItem {
  return {
    id: 'item-1',
    invoice_id: 'invoice-1',
    sort_order: 0,
    description: 'Arbete',
    quantity: 1,
    unit: 'tim',
    unit_price: 10000,
    line_total: 10000,
    vat_rate: 25,
    vat_amount: 2500,
    deduction_type: 'rot',
    deduction_amount: 3000,
    labor_hours: 25,
    work_type: 'BYGG',
    housing_designation: 'Stockholm Vasastan 1:23',
    apartment_number: null,
    brf_org_number: null,
    created_at: '2026-06-01T00:00:00Z',
    ...overrides,
  }
}

function makeRotInvoice(overrides: Partial<Invoice> = {}, items?: InvoiceItem[]): Invoice {
  return makeInvoice({
    status: 'paid',
    paid_at: '2026-06-20T10:00:00Z',
    deduction_total: 3000,
    deduction_personnummer_encrypted: encryptPersonnummer(PNR_A),
    deduction_personnummer_last4: PNR_A.slice(-4),
    items: items ?? [makeItem()],
    ...overrides,
  })
}

describe('buildRotRutFile: rot', () => {
  it('produces a schema-shaped rot file for a paid invoice', () => {
    const result = buildRotRutFile({
      type: 'rot',
      name: 'ROT 2026-07-02',
      invoices: [makeRotInvoice()],
      today: TODAY,
    })

    expect(result.blockers).toHaveLength(0)
    expect(result.arenden).toHaveLength(1)
    expect(result.requested_total).toBe(3000)
    expect(result.file_name).toBe('rot_begaran_2026-07-02.xml')

    const xml = result.xml!
    expect(xml).toContain('<?xml version="1.0" encoding="UTF-8"?>')
    expect(xml).toContain('xmlns:ns1="http://xmls.skatteverket.se/se/skatteverket/ht/begaran/6.0"')
    expect(xml).toContain('xmlns:ns2="http://xmls.skatteverket.se/se/skatteverket/ht/komponent/begaran/6.0"')
    expect(xml).toContain('<ns2:NamnPaBegaran>ROT 2026-07-02</ns2:NamnPaBegaran>')
    expect(xml).toContain('<ns2:RotBegaran>')
    expect(xml).toContain(`<ns2:Kopare>${PNR_A}</ns2:Kopare>`)
    expect(xml).toContain('<ns2:BetalningsDatum>2026-06-20</ns2:BetalningsDatum>')
    expect(xml).toContain('<ns2:PrisForArbete>12500</ns2:PrisForArbete>')
    expect(xml).toContain('<ns2:BetaltBelopp>9500</ns2:BetaltBelopp>')
    expect(xml).toContain('<ns2:BegartBelopp>3000</ns2:BegartBelopp>')
    expect(xml).toContain('<ns2:Ovrigkostnad>0</ns2:Ovrigkostnad>')
    expect(xml).toContain('<ns2:Fastighetsbeteckning>Stockholm Vasastan 1:23</ns2:Fastighetsbeteckning>')
    expect(xml).toContain('<ns2:Bygg>')
    expect(xml).toContain('<ns2:AntalTimmar>25</ns2:AntalTimmar>')
    expect(xml).toContain('<ns2:Materialkostnad>0</ns2:Materialkostnad>')
  })

  it('asks for the lower amount the invoice was written with, and says the buyer paid the rest', () => {
    const lines = [10000, 3333, 777.77].map((unit_price) => ({ quantity: 1, unit_price, vat_rate: 25, deduction_type: 'rot' as const, work_type: 'BYGG' }))
    const amounts = computeLineDeductions(lines, { currency: 'SEK', ownAmount: 1001 })
    const items = lines.map(({ unit_price }, i) =>
      makeItem({ id: `item-${i}`, unit_price, line_total: unit_price, vat_amount: roundOre(unit_price * 0.25), deduction_amount: amounts[i], labor_hours: 8 }),
    )
    const result = buildRotRutFile({ type: 'rot', name: 'ROT', invoices: [makeRotInvoice({ deduction_total: 1001 }, items)], today: TODAY })

    expect(result.blockers).toEqual([])
    expect(result.requested_total).toBe(1001)
    // 14 110,77 + 25 % = 17 638,46 for the work, of which 1 001 is asked for.
    expect(result.xml).toContain('<ns2:PrisForArbete>17638</ns2:PrisForArbete>')
    expect(result.xml).toContain('<ns2:BetaltBelopp>16637</ns2:BetaltBelopp>')
    expect(result.xml).toContain('<ns2:BegartBelopp>1001</ns2:BegartBelopp>')
  })

  it('is byte-identical for a plain SEK invoice (conversion is a no-op)', () => {
    // Locks the SEK output: threading currency through the amount block must
    // not move a single character for the overwhelmingly common case.
    const expected = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<ns1:Begaran xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"'
        + ' xmlns:ns1="http://xmls.skatteverket.se/se/skatteverket/ht/begaran/6.0"'
        + ' xmlns:ns2="http://xmls.skatteverket.se/se/skatteverket/ht/komponent/begaran/6.0">',
      '\t<ns2:NamnPaBegaran>ROT 2026-07-02</ns2:NamnPaBegaran>',
      '\t<ns2:RotBegaran>',
      '\t\t<ns2:Arenden>',
      `\t\t\t<ns2:Kopare>${PNR_A}</ns2:Kopare>`,
      '\t\t\t<ns2:BetalningsDatum>2026-06-20</ns2:BetalningsDatum>',
      '\t\t\t<ns2:PrisForArbete>12500</ns2:PrisForArbete>',
      '\t\t\t<ns2:BetaltBelopp>9500</ns2:BetaltBelopp>',
      '\t\t\t<ns2:BegartBelopp>3000</ns2:BegartBelopp>',
      '\t\t\t<ns2:FakturaNr>F-2024001</ns2:FakturaNr>',
      '\t\t\t<ns2:Ovrigkostnad>0</ns2:Ovrigkostnad>',
      '\t\t\t<ns2:Fastighetsbeteckning>Stockholm Vasastan 1:23</ns2:Fastighetsbeteckning>',
      '\t\t\t<ns2:UtfortArbete>',
      '\t\t\t\t<ns2:Bygg>',
      '\t\t\t\t\t<ns2:AntalTimmar>25</ns2:AntalTimmar>',
      '\t\t\t\t\t<ns2:Materialkostnad>0</ns2:Materialkostnad>',
      '\t\t\t\t</ns2:Bygg>',
      '\t\t\t</ns2:UtfortArbete>',
      '\t\t</ns2:Arenden>',
      '\t</ns2:RotBegaran>',
      '</ns1:Begaran>',
    ].join('\n')

    const result = buildRotRutFile({
      type: 'rot',
      name: 'ROT 2026-07-02',
      invoices: [makeRotInvoice()],
      today: TODAY,
    })
    expect(result.xml).toBe(expected)
  })

  it('emits ärende elements in the XSD sequence order', () => {
    const xml = buildRotRutFile({
      type: 'rot',
      name: 'Ordning',
      invoices: [makeRotInvoice()],
      today: TODAY,
    }).xml!

    const order = [
      'Kopare',
      'BetalningsDatum',
      'PrisForArbete',
      'BetaltBelopp',
      'BegartBelopp',
      'FakturaNr',
      'Ovrigkostnad',
      'Fastighetsbeteckning',
      'UtfortArbete',
    ]
    const positions = order.map((el) => xml.indexOf(`<ns2:${el}`))
    for (const pos of positions) expect(pos).toBeGreaterThan(-1)
    for (let i = 1; i < positions.length; i++) {
      expect(positions[i]).toBeGreaterThan(positions[i - 1])
    }
  })

  it('aggregates hours per work type and orders work elements per XSD', () => {
    const items = [
      makeItem({ id: 'i1', work_type: 'VVS', labor_hours: 3, line_total: 3000, vat_amount: 750, deduction_amount: 900 }),
      makeItem({ id: 'i2', work_type: 'EL', labor_hours: 2, line_total: 2000, vat_amount: 500, deduction_amount: 600 }),
      makeItem({ id: 'i3', work_type: 'VVS', labor_hours: 2.4, line_total: 1000, vat_amount: 250, deduction_amount: 300 }),
    ]
    const xml = buildRotRutFile({
      type: 'rot',
      name: 'Aggregering',
      invoices: [makeRotInvoice({}, items)],
      today: TODAY,
    }).xml!

    // 3 + 2.4 h VVS → 6: whole hours (XSD long), rounded up (SKV 4551, SKV 4552)
    expect(xml).toMatch(/<ns2:Vvs>\s*<ns2:AntalTimmar>6<\/ns2:AntalTimmar>/)
    expect(xml).toMatch(/<ns2:El>\s*<ns2:AntalTimmar>2<\/ns2:AntalTimmar>/)
    // El precedes Vvs in the XSD sequence
    expect(xml.indexOf('<ns2:El>')).toBeLessThan(xml.indexOf('<ns2:Vvs>'))
  })

  it('uses lägenhetsnummer + normalized BRF orgnr for bostadsrätt', () => {
    const items = [
      makeItem({ housing_designation: null, apartment_number: '1101', brf_org_number: '769600-1234' }),
    ]
    const xml = buildRotRutFile({
      type: 'rot',
      name: 'Brf',
      invoices: [makeRotInvoice({}, items)],
      today: TODAY,
    }).xml!

    expect(xml).not.toContain('Fastighetsbeteckning')
    expect(xml).toContain('<ns2:LagenhetsNr>1101</ns2:LagenhetsNr>')
    expect(xml).toContain('<ns2:BrfOrgNr>167696001234</ns2:BrfOrgNr>')
  })

  it('escapes XML special characters and clamps NamnPaBegaran to 16 chars', () => {
    const items = [makeItem({ housing_designation: 'Gränby 1:2 & "Södra" <3' })]
    const result = buildRotRutFile({
      type: 'rot',
      name: 'Väldigt långt namn på begäran som klipps',
      invoices: [makeRotInvoice({ invoice_number: 'F<&>2026' }, items)],
      today: TODAY,
    })
    const xml = result.xml!

    expect(xml).toContain('Gränby 1:2 &amp; &quot;Södra&quot; &lt;3')
    expect(xml).toContain('<ns2:FakturaNr>F&lt;&amp;&gt;2026</ns2:FakturaNr>')
    const name = xml.match(/<ns2:NamnPaBegaran>(.*)<\/ns2:NamnPaBegaran>/)?.[1]
    expect(name).toBe('Väldigt långt na')
  })
})

describe('buildRotRutFile: rut', () => {
  function makeRutInvoice(items: InvoiceItem[]): Invoice {
    return makeRotInvoice(
      { deduction_personnummer_encrypted: encryptPersonnummer(PNR_B) },
      items,
    )
  }

  it('wraps ärenden in HushallBegaran and accepts IT-tjänster', () => {
    const items = [
      makeItem({ deduction_type: 'rut', work_type: 'IT', labor_hours: 4, housing_designation: null, deduction_amount: 5000 }),
    ]
    const xml = buildRotRutFile({
      type: 'rut',
      name: 'RUT juni',
      invoices: [makeRutInvoice(items)],
      today: TODAY,
    }).xml!

    expect(xml).toContain('<ns2:HushallBegaran>')
    expect(xml).not.toContain('RotBegaran')
    expect(xml).toMatch(/<ns2:ItTjanster>\s*<ns2:AntalTimmar>4<\/ns2:AntalTimmar>/)
    // No property elements for rut
    expect(xml).not.toContain('Fastighetsbeteckning')
  })

  it('reports schablontjänster as Utfort without hours', () => {
    const items = [
      makeItem({ deduction_type: 'rut', work_type: 'TVATT', labor_hours: null, housing_designation: null, deduction_amount: 250 }),
    ]
    const xml = buildRotRutFile({
      type: 'rut',
      name: 'Schablon',
      invoices: [makeRutInvoice(items)],
      today: TODAY,
    }).xml!

    expect(xml).toMatch(/<ns2:TvattVidTvattinrattning>\s*<ns2:Utfort>true<\/ns2:Utfort>/)
    expect(xml).not.toContain('AntalTimmar')
  })

  it('reports half a schablontjänst\'s price as PrisForArbete, as Skatteverket\'s own example does', () => {
    // exempel_rut_3st.xml: TvattVidTvattinrattning, PrisForArbete 1220,
    // BetaltBelopp 610, BegartBelopp 610 (IL 67 kap. 11 a §: 50 % of the
    // price incl. moms is arbetskostnad, the deduction 25 % of the price).
    const deduction = computeLineDeductions(
      [{ unit_price: 1952, quantity: 1, deduction_type: 'rut', work_type: 'TVATT', vat_rate: 25 }],
      { currency: 'SEK' },
    )[0]
    expect(deduction).toBe(610)
    const items = [
      makeItem({
        deduction_type: 'rut',
        work_type: 'TVATT',
        labor_hours: null,
        housing_designation: null,
        unit_price: 1952,
        line_total: 1952,
        vat_amount: 488,
        deduction_amount: deduction,
      }),
    ]
    const result = buildRotRutFile({ type: 'rut', name: 'Schablon', invoices: [makeRutInvoice(items)], today: TODAY })
    expect(result.blockers).toEqual([])
    expect(result.arenden[0]).toMatchObject({ pris_for_arbete: 1220, betalt_belopp: 610, begart_belopp: 610 })
    expect(result.xml).toContain('<ns2:PrisForArbete>1220</ns2:PrisForArbete>')
    expect(result.xml).toContain('<ns2:BetaltBelopp>610</ns2:BetaltBelopp>')
    expect(result.xml).toContain('<ns2:BegartBelopp>610</ns2:BegartBelopp>')
  })

  it('adds a schablontjänst\'s half to other RUT work on the same invoice', () => {
    const items = [
      makeItem({ id: 't', deduction_type: 'rut', work_type: 'TVATT', labor_hours: null, housing_designation: null, line_total: 1952, vat_amount: 488, deduction_amount: 610 }),
      makeItem({ id: 'k', deduction_type: 'rut', work_type: 'KLAD', labor_hours: 2, housing_designation: null, line_total: 1000, vat_amount: 250, deduction_amount: 625 }),
    ]
    const result = buildRotRutFile({ type: 'rut', name: 'Blandat', invoices: [makeRutInvoice(items)], today: TODAY })
    expect(result.blockers).toEqual([])
    // 1 220 + 1 250 = 2 470; begärt 610 + 625 = 1 235; betalt 2 470 - 1 235.
    expect(result.arenden[0]).toMatchObject({ pris_for_arbete: 2470, betalt_belopp: 1235, begart_belopp: 1235 })
  })

  it('keeps the generic message when a schablon invoice misses the cap by a krona, not by half the price', () => {
    // PrisForArbete 1 220, begärt 611, betalt 609: refused, but not a 50 % legacy invoice.
    const items = [
      makeItem({ deduction_type: 'rut', work_type: 'TVATT', labor_hours: null, housing_designation: null, line_total: 1952, vat_amount: 488, deduction_amount: 611 }),
    ]
    const result = evaluateInvoiceForFile('rut', makeRutInvoice(items), { today: TODAY })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.blocker.code).toBe('DEDUCTION_EXCEEDS_PAYMENT')
      expect(result.blocker.message).toContain('Kontrollera avdragsraderna')
      expect(result.blocker.message).not.toContain('kreditfaktura')
    }
  })

  it('files a half-öre tie the invoice stored, with begärt within betalt', () => {
    // 79,98 + 25 % moms = 99,98; the invoice stores the capped 24 kr claim.
    const deduction = computeLineDeductions(
      [{ unit_price: 79.98, quantity: 1, deduction_type: 'rut', work_type: 'TVATT', vat_rate: 25 }],
      { currency: 'SEK' },
    )[0]
    expect(deduction).toBe(24)
    const items = [
      makeItem({ deduction_type: 'rut', work_type: 'TVATT', labor_hours: null, housing_designation: null, unit_price: 79.98, line_total: 79.98, vat_amount: 20, deduction_amount: deduction }),
    ]
    const result = buildRotRutFile({ type: 'rut', name: 'Kant', invoices: [makeRutInvoice(items)], today: TODAY })
    expect(result.blockers).toEqual([])
    expect(result.arenden[0]).toMatchObject({ pris_for_arbete: 49, betalt_belopp: 25, begart_belopp: 24 })
  })

  it('refuses an invoice that deducted 50 % of a schablontjänst\'s whole price, naming the repair', () => {
    // Saved before the schablon share: 1 220 kr deducted on a 2 440 kr service.
    const items = [
      makeItem({ deduction_type: 'rut', work_type: 'TVATT', labor_hours: null, housing_designation: null, line_total: 1952, vat_amount: 488, deduction_amount: 1220 }),
    ]
    const result = evaluateInvoiceForFile('rut', makeRutInvoice(items), { today: TODAY })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.blocker.code).toBe('DEDUCTION_EXCEEDS_PAYMENT')
      expect(result.blocker.message).toContain('25 procent av priset')
      expect(result.blocker.message).toContain('kreditfaktura')
    }
  })
})

describe('foreign-currency invoices: kronor conversion', () => {
  /**
   * Begaran.xsd has no currency attribute: every belopp is an xs:long in
   * kronor. The ledger already converts (BAS 1513 is debited in SEK), so the
   * file has to convert with the same rate or the receivable can never clear.
   */

  /** The ledger's own 1513 debit for this invoice, per öre. */
  function ledger1513(invoice: Invoice): number {
    const lines = proposeSendLines({ invoice, entityType: 'enskild_firma' })
    return lines
      .filter((l) => l.account_number === '1513')
      .reduce((sum, l) => sum + (parseFloat(l.debit_amount) || 0), 0)
  }

  const EUR_RATE = 11.4

  function makeEurRotInvoice(item: Partial<InvoiceItem>, overrides: Partial<Invoice> = {}): Invoice {
    const merged = makeItem(item)
    return makeRotInvoice(
      {
        currency: 'EUR',
        exchange_rate: EUR_RATE,
        subtotal: merged.line_total,
        vat_amount: merged.vat_amount,
        total: merged.line_total + merged.vat_amount,
        ...overrides,
      },
      [merged],
    )
  }

  it('emits SEK whole kronor for a 3 000 EUR rot invoice', () => {
    // 3 000 EUR arbete + 750 EUR moms = 3 750 EUR inkl. moms; avdrag 30% av
    // inkl.-moms-arbetet = 1 125 EUR (HUSFL 6-9 §§), rate 11,40:
    //   PrisForArbete 34 200 + 8 550   = 42 750 kr
    //   BegartBelopp  1 125 × 11,40    = 12 825 kr
    //   BetaltBelopp  42 750 - 12 825  = 29 925 kr
    const invoice = makeEurRotInvoice({
      unit_price: 3000,
      quantity: 1,
      line_total: 3000,
      vat_amount: 750,
      deduction_amount: 1125,
      labor_hours: 10,
    })

    const result = buildRotRutFile({ type: 'rot', name: 'EUR', invoices: [invoice], today: TODAY })
    expect(result.blockers).toHaveLength(0)

    const xml = result.xml!
    expect(xml).toContain('<ns2:PrisForArbete>42750</ns2:PrisForArbete>')
    expect(xml).toContain('<ns2:BegartBelopp>12825</ns2:BegartBelopp>')
    expect(xml).toContain('<ns2:BetaltBelopp>29925</ns2:BetaltBelopp>')
    expect(result.requested_total).toBe(12825)

    // The begäran and the receivable must be the same claim (whole kronor,
    // floored: the file may never ask for more than the 1513 fordran).
    expect(result.arenden[0].begart_belopp).toBe(Math.floor(ledger1513(invoice)))
  })

  it('asks for 8 906 kr, not 781, on the 781.25 EUR deduction case', () => {
    // The bug this test pins: a EUR avdrag booked to 1513 in kronor while
    // the begäran asked Skatteverket for the raw EUR figure (read as kronor).
    // 2 083,33 EUR arbete + 520,83 moms = 2 604,16 inkl.; 30% = 781,25 EUR
    // = 8 906,25 kr at 11,40, whole-kronor 8 906 in the file.
    const invoice = makeEurRotInvoice({
      unit_price: 2083.33,
      quantity: 1,
      line_total: 2083.33,
      vat_amount: 520.83,
      deduction_amount: 781.25,
      labor_hours: 8,
    })

    const result = buildRotRutFile({ type: 'rot', name: 'EUR 625', invoices: [invoice], today: TODAY })
    expect(result.blockers).toHaveLength(0)

    const xml = result.xml!
    expect(xml).toContain('<ns2:BegartBelopp>8906</ns2:BegartBelopp>')
    expect(xml).not.toContain('<ns2:BegartBelopp>781</ns2:BegartBelopp>')
    expect(ledger1513(invoice)).toBe(8906.25)
    expect(result.arenden[0].begart_belopp).toBe(8906)
  })

  it('MISSING_EXCHANGE_RATE rather than a guessed figure when the rate is absent', () => {
    for (const rate of [null, 0, -1]) {
      const invoice = makeEurRotInvoice(
        { unit_price: 3000, line_total: 3000, vat_amount: 750, deduction_amount: 900 },
        { exchange_rate: rate },
      )
      const result = evaluateInvoiceForFile('rot', invoice)
      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.blocker.code).toBe('MISSING_EXCHANGE_RATE')
        expect(result.blocker.message).toContain('växelkurs')
      }
    }
  })

  it('refuses to build a file from a rate-less foreign invoice', () => {
    const invoice = makeEurRotInvoice(
      { unit_price: 3000, line_total: 3000, vat_amount: 750, deduction_amount: 900 },
      { exchange_rate: null },
    )
    const result = buildRotRutFile({ type: 'rot', name: 'Utan kurs', invoices: [invoice], today: TODAY })
    expect(result.xml).toBeNull()
    expect(result.requested_total).toBe(0)
    expect(result.blockers.map((b) => b.code)).toEqual(['MISSING_EXCHANGE_RATE'])
  })

  it('requested_total sums kronor, never mixed currencies', () => {
    // One SEK invoice (3 000 kr avdrag) + one EUR invoice (900 EUR = 10 260 kr).
    const sekInvoice = makeRotInvoice()
    const eurInvoice = makeEurRotInvoice({
      unit_price: 3000,
      quantity: 1,
      line_total: 3000,
      vat_amount: 750,
      deduction_amount: 900,
      labor_hours: 10,
    })

    const result = buildRotRutFile({
      type: 'rot',
      name: 'Blandad valuta',
      invoices: [sekInvoice, eurInvoice],
      today: TODAY,
    })

    expect(result.blockers).toHaveLength(0)
    expect(result.arenden.map((a) => a.begart_belopp)).toEqual([3000, 10260])
    expect(result.requested_total).toBe(13260)
    // The old scalar added 3 000 kr to 900 EUR and called it 3 900.
    expect(result.requested_total).not.toBe(3900)
  })
})

describe('eligibility blockers', () => {
  it('NOT_PAID for unpaid invoices', () => {
    const result = evaluateInvoiceForFile('rot', makeRotInvoice({ status: 'sent' }))
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.blocker.code).toBe('NOT_PAID')
  })

  it('MISSING_PAYMENT_DATE when paid without paid_at', () => {
    const result = evaluateInvoiceForFile('rot', makeRotInvoice({ paid_at: null }))
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.blocker.code).toBe('MISSING_PAYMENT_DATE')
  })

  it('FUTURE_PAYMENT_DATE when the recorded payment is after today', () => {
    const result = evaluateInvoiceForFile(
      'rot',
      makeRotInvoice({ paid_at: '2026-07-03T10:00:00Z' }),
      { today: TODAY },
    )
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.blocker.code).toBe('FUTURE_PAYMENT_DATE')
  })

  it('NO_DEDUCTION_OF_TYPE when the invoice has no lines of the requested type', () => {
    const result = evaluateInvoiceForFile('rut', makeRotInvoice())
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.blocker.code).toBe('NO_DEDUCTION_OF_TYPE')
  })

  it('NO_DEDUCTION_OF_TYPE points at the other type when the deduction is the other kind', () => {
    // A rot invoice evaluated as rut must say "this is ROT", not just "no
    // rut lines": the dialog's empty list gave no pointer at all (#1884).
    const result = evaluateInvoiceForFile('rut', makeRotInvoice())
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.blocker.message).toContain('ROT')
      expect(result.blocker.message).toContain('hanteras under ROT')
    }
  })

  it('NO_DEDUCTION_OF_TYPE keeps the plain message when no deduction lines exist at all', () => {
    const items = [makeItem({ deduction_type: null, work_type: null, deduction_amount: 0 })]
    const result = evaluateInvoiceForFile('rot', makeRotInvoice({}, items))
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.blocker.code).toBe('NO_DEDUCTION_OF_TYPE')
      expect(result.blocker.message).toBe('Fakturan har inga ROT-rader.')
    }
  })

  it('DEDUCTION_TOTAL_MISSING when lines carry a deduction the header never recorded', () => {
    // Older imports left deduction_total NULL/0 despite deduction lines:
    // those invoices previously fell out of the candidate query entirely.
    for (const headerTotal of [0, undefined]) {
      const result = evaluateInvoiceForFile(
        'rot',
        makeRotInvoice({ deduction_total: headerTotal }),
      )
      expect(result.ok).toBe(false)
      if (!result.ok) expect(result.blocker.code).toBe('DEDUCTION_TOTAL_MISSING')
    }
  })

  it('DEDUCTION_TOTAL_MISSING wins over NOT_PAID (the missing header is why the status is stuck)', () => {
    const result = evaluateInvoiceForFile(
      'rot',
      makeRotInvoice({ deduction_total: 0, status: 'partially_paid', remaining_amount: 3000 }),
    )
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.blocker.code).toBe('DEDUCTION_TOTAL_MISSING')
  })

  it('accepts partially_paid when the customer share is settled (older settlement paths)', () => {
    // Customer share = total - deduction_total = 9 500; paid_amount covers it
    // even though the status never flipped to paid.
    const result = evaluateInvoiceForFile(
      'rot',
      makeRotInvoice({ status: 'partially_paid', remaining_amount: 0, paid_amount: 9500 }),
    )
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.value.arende.begart_belopp).toBe(3000)
      expect(result.value.arende.betalnings_datum).toBe('2026-06-20')
    }
  })

  it('derives the customer share from header fields, not the stored remaining_amount', () => {
    // payment-sync's storno path recomputes remaining_amount WITHOUT
    // subtracting deduction_total (total - paid = 3 000 here), so the stored
    // column can carry Skatteverkets share. The gate must key on
    // total - paid_amount - deduction_total = 0 and accept anyway.
    const result = evaluateInvoiceForFile(
      'rot',
      makeRotInvoice({ status: 'partially_paid', remaining_amount: 3000, paid_amount: 9500 }),
    )
    expect(result.ok).toBe(true)
  })

  // Same formatting as the blocker message (sv-SE uses NBSP thousands
  // separators, so a typed-out literal would never match).
  const svAmount = (n: number): string =>
    n.toLocaleString('sv-SE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })

  it('NOT_PAID with the outstanding amount for a genuinely partial payment', () => {
    const result = evaluateInvoiceForFile(
      'rot',
      makeRotInvoice({ status: 'partially_paid', remaining_amount: 4500, paid_amount: 5000 }),
    )
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.blocker.code).toBe('NOT_PAID')
      expect(result.blocker.message).toContain('delbetald')
      expect(result.blocker.message).toContain(`${svAmount(4500)} kr`)
    }
  })

  it('reports the TRUE customer share even when remaining_amount is corrupted', () => {
    // Stored remaining says 7 500 (payment-sync storno formula), but the
    // customer share outstanding is 12 500 - 5 000 - 3 000 = 4 500: the
    // message must not tell the user to collect Skatteverkets 3 000 kr.
    const result = evaluateInvoiceForFile(
      'rot',
      makeRotInvoice({ status: 'partially_paid', remaining_amount: 7500, paid_amount: 5000 }),
    )
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.blocker.code).toBe('NOT_PAID')
      expect(result.blocker.message).toContain(svAmount(4500))
      expect(result.blocker.message).not.toContain(svAmount(7500))
    }
  })

  it('MISSING_PAYMENT_DATE for a settled partially_paid invoice without paid_at', () => {
    const result = evaluateInvoiceForFile(
      'rot',
      makeRotInvoice({ status: 'partially_paid', remaining_amount: 0, paid_amount: 9500, paid_at: null }),
    )
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.blocker.code).toBe('MISSING_PAYMENT_DATE')
  })

  it('MIXED_DEDUCTION_TYPES when rot and rut lines share an invoice', () => {
    const items = [
      makeItem(),
      makeItem({ id: 'i2', deduction_type: 'rut', work_type: 'STAD', labor_hours: 2 }),
    ]
    const result = evaluateInvoiceForFile('rot', makeRotInvoice({}, items))
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.blocker.code).toBe('MIXED_DEDUCTION_TYPES')
  })

  it('MISSING_PERSONNUMMER without an encrypted personnummer', () => {
    const result = evaluateInvoiceForFile(
      'rot',
      makeRotInvoice({ deduction_personnummer_encrypted: null }),
    )
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.blocker.code).toBe('MISSING_PERSONNUMMER')
  })

  it('PERSONNUMMER_UNREADABLE on undecryptable ciphertext', () => {
    const result = evaluateInvoiceForFile(
      'rot',
      makeRotInvoice({ deduction_personnummer_encrypted: 'deadbeef' }),
    )
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.blocker.code).toBe('PERSONNUMMER_UNREADABLE')
  })

  it('MISSING_WORK_TYPE when a deduction line has no arbetstyp', () => {
    const result = evaluateInvoiceForFile(
      'rot',
      makeRotInvoice({}, [makeItem({ work_type: null })]),
    )
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.blocker.code).toBe('MISSING_WORK_TYPE')
  })

  it('INVALID_WORK_TYPE for IT flagged as rot (rut-only service)', () => {
    const result = evaluateInvoiceForFile(
      'rot',
      makeRotInvoice({}, [makeItem({ work_type: 'IT' })]),
    )
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.blocker.code).toBe('INVALID_WORK_TYPE')
  })

  it('MISSING_HOURS when a non-schablon line lacks labor hours', () => {
    const result = evaluateInvoiceForFile(
      'rot',
      makeRotInvoice({}, [makeItem({ labor_hours: null })]),
    )
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.blocker.code).toBe('MISSING_HOURS')
  })

  it('HOURS_OUT_OF_RANGE above 999 hours', () => {
    const result = evaluateInvoiceForFile(
      'rot',
      makeRotInvoice({}, [makeItem({ labor_hours: 1200 })]),
    )
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.blocker.code).toBe('HOURS_OUT_OF_RANGE')
  })

  it('MISSING_PROPERTY when a rot invoice has no property info', () => {
    const result = evaluateInvoiceForFile(
      'rot',
      makeRotInvoice({}, [makeItem({ housing_designation: null })]),
    )
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.blocker.code).toBe('MISSING_PROPERTY')
  })

  it('INVALID_BRF_ORGNR on a malformed BRF orgnr', () => {
    const result = evaluateInvoiceForFile(
      'rot',
      makeRotInvoice({}, [
        makeItem({ housing_designation: null, apartment_number: '1101', brf_org_number: '123' }),
      ]),
    )
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.blocker.code).toBe('INVALID_BRF_ORGNR')
  })

  it('PRICE_BELOW_MINIMUM when arbetskostnaden rounds below 2 kr', () => {
    const result = evaluateInvoiceForFile(
      'rot',
      makeRotInvoice({}, [
        makeItem({ line_total: 1, vat_amount: 0, deduction_amount: 0.3, labor_hours: 1 }),
      ]),
    )
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.blocker.code).toBe('PRICE_BELOW_MINIMUM')
  })

  it('ZERO_DEDUCTION when the deduction rounds to 0 kr', () => {
    const result = evaluateInvoiceForFile(
      'rot',
      makeRotInvoice({}, [
        makeItem({ line_total: 100, vat_amount: 25, deduction_amount: 0, labor_hours: 1 }),
      ]),
    )
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.blocker.code).toBe('ZERO_DEDUCTION')
  })

  it('DEDUCTION_EXCEEDS_PAYMENT when begärt belopp exceeds what the buyer paid', () => {
    // 100 kr work, 60 kr deduction → buyer paid 40 kr < 60 kr requested.
    const result = evaluateInvoiceForFile(
      'rot',
      makeRotInvoice({}, [
        makeItem({ line_total: 80, vat_amount: 20, deduction_amount: 60, labor_hours: 1 }),
      ]),
    )
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.blocker.code).toBe('DEDUCTION_EXCEEDS_PAYMENT')
  })

  it('allows begärt belopp equal to betalt belopp (50 % rut)', () => {
    const result = evaluateInvoiceForFile(
      'rut',
      makeRotInvoice({}, [
        makeItem({
          deduction_type: 'rut',
          work_type: 'STAD',
          line_total: 80,
          vat_amount: 20,
          deduction_amount: 50,
          labor_hours: 2,
          housing_designation: null,
        }),
      ]),
    )
    expect(result.ok).toBe(true)
  })

  it('floors a half-krona deduction instead of manufacturing begärt > betalt', () => {
    // 100 kr work + 25 kr moms = 125 kr; rut 50 % = 62,50 kr. The file is
    // whole kronor and the deduction may never exceed the 50 % cap, so the
    // begäran must ask for 62 (floor), not 63 (half-up), which would exceed
    // the cap and trip DEDUCTION_EXCEEDS_PAYMENT on a perfectly correct
    // invoice. Regression for the 2026-08-25 support case. The buyer paid
    // 62,50, stated 62 with the öre dropped (lag 2009:194, 5 §).
    const invoice = makeRotInvoice({}, [
      makeItem({
        deduction_type: 'rut',
        work_type: 'STAD',
        line_total: 100,
        vat_amount: 25,
        deduction_amount: 62.5,
        labor_hours: 1,
        housing_designation: null,
      }),
    ])

    const evaluated = evaluateInvoiceForFile('rut', invoice)
    expect(evaluated.ok).toBe(true)
    if (evaluated.ok) {
      expect(evaluated.value.arende.pris_for_arbete).toBe(125)
      expect(evaluated.value.arende.begart_belopp).toBe(62)
      expect(evaluated.value.arende.betalt_belopp).toBe(62)
    }

    const xml = buildRotRutFile({
      type: 'rut',
      name: 'Halvkrona',
      invoices: [invoice],
      today: TODAY,
    }).xml!
    expect(xml).toContain('<ns2:PrisForArbete>125</ns2:PrisForArbete>')
    expect(xml).toContain('<ns2:BetaltBelopp>62</ns2:BetaltBelopp>')
    expect(xml).toContain('<ns2:BegartBelopp>62</ns2:BegartBelopp>')
  })

  it('floors a ROT half-öre deduction that the old rounding pushed past the 30 % cap', () => {
    // 500 kr labor + 125 moms = 625 kr; ROT 30 % = 187,50. Half-up rounding
    // emitted 188, which exceeded both the statutory cap and the 1513 fordran
    // (and, unlike the RUT-at-50 % case, passed the begärt > betalt guard).
    // The floor emits 187/437 (paid 437,50, öre dropped). Skeptic finding on PR #1910: pins that the fix
    // deliberately lowers this class of previously-passing ROT files by 1 kr.
    const result = evaluateInvoiceForFile(
      'rot',
      makeRotInvoice({}, [
        makeItem({ line_total: 500, vat_amount: 125, deduction_amount: 187.5, labor_hours: 5 }),
      ]),
    )
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.value.arende.pris_for_arbete).toBe(625)
      expect(result.value.arende.begart_belopp).toBe(187)
      expect(result.value.arende.betalt_belopp).toBe(437)
    }
  })

  it('drops the öre from PrisForArbete and BetaltBelopp instead of rounding them up', () => {
    // "Uppgifter om belopp ska anges i hela krontal så att öretal faller
    // bort" (lag 2009:194 om förfarandet vid skattereduktion för
    // hushållsarbete, 5 §). 802,80 kr labor + 200,70 moms = 1 003,50 kr;
    // the invoice credits ROT 301 kr, so the buyer paid 702,50 kr. The file
    // states 1 003 and 702, never 1 004 and 703.
    const invoice = makeRotInvoice({ deduction_total: 301 }, [
      makeItem({ line_total: 802.8, vat_amount: 200.7, deduction_amount: 301, labor_hours: 5 }),
    ])
    const result = evaluateInvoiceForFile('rot', invoice)
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.value.arende.pris_for_arbete).toBe(1003)
      expect(result.value.arende.betalt_belopp).toBe(702)
      expect(result.value.arende.begart_belopp).toBe(301)
    }

    const xml = buildRotRutFile({ type: 'rot', name: 'Halv krona', invoices: [invoice], today: TODAY }).xml!
    expect(xml).toContain('<ns2:PrisForArbete>1003</ns2:PrisForArbete>')
    expect(xml).toContain('<ns2:BetaltBelopp>702</ns2:BetaltBelopp>')
  })

  it('states BetaltBelopp as what the buyer paid, öre dropped, when the credit carries öre', () => {
    // A foreign invoice keeps öre on its SEK credit. 100 EUR labor + 25 EUR
    // moms at 10,0264 = 1 253,30 kr; credit 37,50 EUR = 375,99 kr, so the
    // buyer paid 877,31 kr. Begärt 375, betalt 877, pris 1 253: begärt +
    // betalt stays within the cost. Subtracting the truncated begärt from the
    // price instead would state 878, a krona the buyer never paid.
    const invoice = makeRotInvoice(
      { currency: 'EUR', exchange_rate: 10.0264, subtotal: 100, vat_amount: 25, total: 125, deduction_total: 37.5 },
      [makeItem({ unit_price: 100, line_total: 100, vat_amount: 25, deduction_amount: 37.5, labor_hours: 2 })],
    )
    const result = evaluateInvoiceForFile('rot', invoice)
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.value.arende.pris_for_arbete).toBe(1253)
      expect(result.value.arende.begart_belopp).toBe(375)
      expect(result.value.arende.betalt_belopp).toBe(877)
    }
  })

  it('öre-rounds the deduction sum before flooring so float noise cannot drop a krona', () => {
    // Three öre-level lines summing to exactly 63.00 in FP-land can land at
    // 62.999999...; the floor must apply to the öre-rounded sum (63), not the
    // raw float (62).
    const result = evaluateInvoiceForFile(
      'rut',
      makeRotInvoice({}, [
        makeItem({
          id: 'i1',
          deduction_type: 'rut',
          work_type: 'STAD',
          line_total: 33.6,
          vat_amount: 8.4,
          deduction_amount: 21.0,
          labor_hours: 1,
          housing_designation: null,
        }),
        makeItem({
          id: 'i2',
          deduction_type: 'rut',
          work_type: 'STAD',
          line_total: 33.6,
          vat_amount: 8.4,
          deduction_amount: 20.99,
          labor_hours: 1,
          housing_designation: null,
        }),
        makeItem({
          id: 'i3',
          deduction_type: 'rut',
          work_type: 'STAD',
          line_total: 33.62,
          vat_amount: 8.41,
          deduction_amount: 21.01,
          labor_hours: 1,
          housing_designation: null,
        }),
      ]),
    )
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.value.arende.begart_belopp).toBe(63)
  })

  it('collects blockers per invoice while still emitting eligible ones', () => {
    const result = buildRotRutFile({
      type: 'rot',
      name: 'Blandat',
      invoices: [makeRotInvoice(), makeRotInvoice({ status: 'sent', invoice_number: 'F-BAD' })],
      today: TODAY,
    })
    expect(result.arenden).toHaveLength(1)
    expect(result.blockers).toHaveLength(1)
    expect(result.blockers[0].invoice_number).toBe('F-BAD')
    expect(result.xml).not.toBeNull()
  })

  it('MIXED_PAYMENT_YEARS when one file spans more than one payment year', () => {
    const result = buildRotRutFile({
      type: 'rot',
      name: 'Två år',
      invoices: [
        makeRotInvoice({ id: 'invoice-2026', invoice_number: 'F-2026' }),
        makeRotInvoice({
          id: 'invoice-2025',
          invoice_number: 'F-2025',
          paid_at: '2025-12-30T10:00:00Z',
        }),
      ],
      today: TODAY,
    })

    expect(result.arenden).toHaveLength(1)
    expect(result.blockers).toEqual([
      expect.objectContaining({ invoice_id: 'invoice-2025', code: 'MIXED_PAYMENT_YEARS' }),
    ])
  })

  it('TOO_MANY_CASES when a file contains more than 100 cases', () => {
    // Reuse one encrypted synthetic personnummer. Creating 101 independent
    // ciphertexts would benchmark the KDF rather than the file-size rule.
    const baseInvoice = makeRotInvoice()
    const invoices = Array.from({ length: 101 }, (_, index) => ({
      ...baseInvoice,
      id: `invoice-${index + 1}`,
      invoice_number: `F-${index + 1}`,
    }))
    const result = buildRotRutFile({
      type: 'rot',
      name: 'För många',
      invoices,
      today: TODAY,
    })

    expect(result.arenden).toHaveLength(100)
    expect(result.blockers).toEqual([
      expect.objectContaining({ invoice_id: 'invoice-101', code: 'TOO_MANY_CASES' }),
    ])
  }, 30_000)

  it('returns xml: null when nothing is eligible', () => {
    const result = buildRotRutFile({
      type: 'rot',
      name: 'Tomt',
      invoices: [makeRotInvoice({ status: 'sent' })],
      today: TODAY,
    })
    expect(result.xml).toBeNull()
    expect(result.requested_total).toBe(0)
  })
})

describe('deadline + helpers', () => {
  it('warns when the 31 January deadline has passed', () => {
    const invoice = makeRotInvoice({ paid_at: '2024-12-30T00:00:00Z' })
    const result = buildRotRutFile({ type: 'rot', name: 'Sen', invoices: [invoice], today: TODAY })
    expect(result.warnings).toHaveLength(1)
    expect(result.warnings[0]).toContain('31 januari')
  })

  it('isPastRequestDeadline answers false for a paid date that is not a date', () => {
    expect(isPastRequestDeadline('', '2026-03-01')).toBe(false)
    expect(isPastRequestDeadline('okänt', '2026-03-01')).toBe(false)
  })

  it('isPastRequestDeadline boundary behavior', () => {
    // 31 January 2026 was a Saturday: the last day was Monday 2 February.
    expect(isPastRequestDeadline('2025-06-01', '2026-01-31')).toBe(false)
    expect(isPastRequestDeadline('2025-06-01', '2026-02-02')).toBe(false)
    expect(isPastRequestDeadline('2025-06-01', '2026-02-03')).toBe(true)
    // 31 January 2025 was a Friday: no shift.
    expect(isPastRequestDeadline('2024-06-01', '2025-01-31')).toBe(false)
    expect(isPastRequestDeadline('2024-06-01', '2025-02-01')).toBe(true)
    expect(isPastRequestDeadline('2026-01-15', '2026-07-02')).toBe(false)
    // 31 January 2027 is a Sunday: 2026 payments may still be requested on
    // Monday 1 February (lag 1930:173 2 §), the deadline row's own date.
    expect(isPastRequestDeadline('2026-12-30', '2027-01-31')).toBe(false)
    expect(isPastRequestDeadline('2026-12-30', '2027-02-01')).toBe(false)
    expect(isPastRequestDeadline('2026-12-30', '2027-02-02')).toBe(true)
  })

  it('normalizeBrfOrgNr handles 10/12 digits and rejects the rest', () => {
    expect(normalizeBrfOrgNr('769600-0000')).toBe('167696000000')
    expect(normalizeBrfOrgNr('167696000000')).toBe('167696000000')
    expect(normalizeBrfOrgNr('76960')).toBeNull()
    // 12 digits without the sekelsiffra 16 prefix is not a valid orgnr.
    expect(normalizeBrfOrgNr('123456789012')).toBeNull()
  })

  it('matches the shape of Skatteverkets official rot example', () => {
    // Mirror exempel_rot_3st.xml ärende 2: fastighet + one work type.
    const items = [
      makeItem({
        work_type: 'GLAS_PLAT',
        labor_hours: 4,
        housing_designation: 'TEST 1:7',
        line_total: 1600,
        vat_amount: 400,
        deduction_amount: 600,
      }),
    ]
    const xml = buildRotRutFile({
      type: 'rot',
      name: 'Exempel Rot',
      invoices: [makeRotInvoice({}, items)],
      today: TODAY,
    }).xml!

    expect(xml).toMatch(
      /<ns2:Arenden>\s*<ns2:Kopare>\d{12}<\/ns2:Kopare>\s*<ns2:BetalningsDatum>\d{4}-\d{2}-\d{2}<\/ns2:BetalningsDatum>\s*<ns2:PrisForArbete>2000<\/ns2:PrisForArbete>\s*<ns2:BetaltBelopp>1400<\/ns2:BetaltBelopp>\s*<ns2:BegartBelopp>600<\/ns2:BegartBelopp>/,
    )
    expect(xml).toMatch(/<ns2:Fastighetsbeteckning>TEST 1:7<\/ns2:Fastighetsbeteckning>\s*<ns2:UtfortArbete>\s*<ns2:GlasPlatarbete>/)
  })
})

describe('evaluateInvoiceForFile: reclaimed deduction (rot_rut_reclaim)', () => {
  it('DEDUCTION_RECLAIMED blocks an invoice whose refused share was booked onto the customer', () => {
    const result = evaluateInvoiceForFile('rot', makeRotInvoice({ deduction_reclaimed_total: 1000 }))
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.blocker.code).toBe('DEDUCTION_RECLAIMED')
  })

  it('a zero or absent reclaimed total changes nothing', () => {
    expect(evaluateInvoiceForFile('rot', makeRotInvoice({ deduction_reclaimed_total: 0 })).ok).toBe(true)
    expect(evaluateInvoiceForFile('rot', makeRotInvoice()).ok).toBe(true)
  })
})

describe('buildRotRutFile: material and övrig kostnad from the rows without avdrag', () => {
  /** A priced row without avdrag, optionally picked from an article of `articleType`. */
  function extraRow(
    sortOrder: number,
    lineTotal: number,
    vat: number,
    articleType: 'vara' | 'tjanst' | null,
    overrides: Partial<InvoiceItem> = {},
  ): HusFileItem {
    return {
      ...makeItem({
        id: `extra-${sortOrder}`,
        sort_order: sortOrder,
        description: 'Rad utan avdrag',
        line_total: lineTotal,
        unit_price: lineTotal,
        vat_amount: vat,
        deduction_type: null,
        deduction_amount: 0,
        labor_hours: null,
        work_type: null,
        housing_designation: null,
        article_id: articleType ? `article-${sortOrder}` : null,
        ...overrides,
      }),
      article: articleType ? { type: articleType } : null,
    }
  }

  it('states the transport row of a RUT garden invoice as Ovrigkostnad 1 250, not 0', () => {
    // Garden work 26 800 + 6 700 moms (24 h, RUT 16 750), a text row, and a
    // row "Övriga kostnader" of 1 000 + 250 moms from a service article.
    const items: HusFileItem[] = [
      makeItem({
        sort_order: 0,
        line_total: 26800,
        unit_price: 26800,
        vat_amount: 6700,
        deduction_type: 'rut',
        deduction_amount: 16750,
        work_type: 'TRADGARD',
        labor_hours: 24,
        housing_designation: null,
      }),
      // A text row carries no amount; one that did would still count for nothing.
      { ...extraRow(1, 500, 125, 'vara'), line_type: 'text' },
      extraRow(2, 1000, 250, 'tjanst'),
    ]
    const result = buildRotRutFile({
      type: 'rut',
      name: 'RUT',
      invoices: [makeRotInvoice({ deduction_total: 16750 }, items)],
      today: TODAY,
    })

    expect(result.blockers).toEqual([])
    expect(result.arenden[0]).toMatchObject({
      pris_for_arbete: 33500,
      betalt_belopp: 16750,
      begart_belopp: 16750,
      material_kostnad: 0,
      ovrig_kostnad: 1250,
    })
    const xml = result.xml!
    expect(xml).toContain('<ns2:Ovrigkostnad>1250</ns2:Ovrigkostnad>')
    expect(xml).toMatch(
      /<ns2:Tradgardsarbete>\s*<ns2:AntalTimmar>24<\/ns2:AntalTimmar>\s*<ns2:Materialkostnad>0<\/ns2:Materialkostnad>/,
    )
  })

  it('states material per service and travel as övrig kostnad, as Skatteverket\'s e-tjänst manual does', () => {
    // Skatteverket, "Manual för Skatteverket e-tjänst, Rot och rut", the
    // Jans Måleri invoice: Arbete fönster 12 h 4 800, Fönster 14 000,
    // Arbete målning 20 h 8 000, Färg mm 2 880, Reseersättning 300, all
    // + 25 % moms. The manual states: Pris för arbete 16 000, Materialkostnad
    // Bygg 17 500, Materialkostnad Målning 3 600, Övrig kostnad 375.
    const items: HusFileItem[] = [
      makeItem({ sort_order: 0, line_total: 4800, unit_price: 4800, vat_amount: 1200, deduction_amount: 1800, labor_hours: 12, work_type: 'BYGG' }),
      extraRow(1, 14000, 3500, 'vara'),
      makeItem({ id: 'item-2', sort_order: 2, line_total: 8000, unit_price: 8000, vat_amount: 2000, deduction_amount: 3000, labor_hours: 20, work_type: 'MALNING' }),
      extraRow(3, 2880, 720, 'vara'),
      extraRow(4, 300, 75, null),
    ]
    const result = buildRotRutFile({
      type: 'rot',
      name: 'ROT',
      invoices: [makeRotInvoice({ deduction_total: 4800 }, items)],
      today: TODAY,
    })

    expect(result.blockers).toEqual([])
    expect(result.arenden[0]).toMatchObject({ pris_for_arbete: 16000, material_kostnad: 21100, ovrig_kostnad: 375 })
    const xml = result.xml!
    expect(xml).toContain('<ns2:Ovrigkostnad>375</ns2:Ovrigkostnad>')
    expect(xml).toMatch(/<ns2:Bygg>\s*<ns2:AntalTimmar>12<\/ns2:AntalTimmar>\s*<ns2:Materialkostnad>17500<\/ns2:Materialkostnad>/)
    expect(xml).toMatch(
      /<ns2:MalningTapetsering>\s*<ns2:AntalTimmar>20<\/ns2:AntalTimmar>\s*<ns2:Materialkostnad>3600<\/ns2:Materialkostnad>/,
    )
  })

  it('reads the rows in invoice order, whatever order they arrive in, and gives material above all work to the first service', () => {
    const items: HusFileItem[] = [
      makeItem({ id: 'item-2', sort_order: 3, line_total: 8000, unit_price: 8000, vat_amount: 2000, deduction_amount: 3000, labor_hours: 20, work_type: 'MALNING' }),
      extraRow(4, 2000, 500, 'vara'),
      makeItem({ sort_order: 1, line_total: 4800, unit_price: 4800, vat_amount: 1200, deduction_amount: 1800, labor_hours: 12, work_type: 'BYGG' }),
      extraRow(0, 400, 100, 'vara'),
    ]
    const xml = buildRotRutFile({
      type: 'rot',
      name: 'ROT',
      invoices: [makeRotInvoice({ deduction_total: 4800 }, items)],
      today: TODAY,
    }).xml!

    expect(xml).toMatch(/<ns2:Bygg>\s*<ns2:AntalTimmar>12<\/ns2:AntalTimmar>\s*<ns2:Materialkostnad>500<\/ns2:Materialkostnad>/)
    expect(xml).toMatch(/<ns2:MalningTapetsering>\s*<ns2:AntalTimmar>20<\/ns2:AntalTimmar>\s*<ns2:Materialkostnad>2500<\/ns2:Materialkostnad>/)
    expect(xml).toContain('<ns2:Ovrigkostnad>0</ns2:Ovrigkostnad>')
  })

  it('states no material under a schablontjänst, but still states its övrig kostnad', () => {
    // Skatteverket: "När det gäller rutarbeten där arbetskostnaden beräknas
    // enligt schablon ska inte materialkostnad och antal timmar anges".
    const items: HusFileItem[] = [
      makeItem({ sort_order: 0, deduction_type: 'rut', work_type: 'TVATT', labor_hours: null, housing_designation: null, deduction_amount: 250 }),
      extraRow(1, 400, 100, 'vara'),
      extraRow(2, 200, 50, 'tjanst'),
    ]
    const result = buildRotRutFile({
      type: 'rut',
      name: 'RUT',
      invoices: [makeRotInvoice({ deduction_total: 250 }, items)],
      today: TODAY,
    })

    expect(result.arenden[0]).toMatchObject({ material_kostnad: 0, ovrig_kostnad: 250 })
    expect(result.xml).not.toContain('Materialkostnad')
    expect(result.xml).toContain('<ns2:Ovrigkostnad>250</ns2:Ovrigkostnad>')
  })

  it('passes over a schablontjänst and states its neighbouring material under the work with hours', () => {
    const items: HusFileItem[] = [
      makeItem({ sort_order: 0, deduction_type: 'rut', work_type: 'TVATT', labor_hours: null, housing_designation: null, deduction_amount: 250 }),
      extraRow(1, 400, 100, 'vara'),
      makeItem({ id: 'item-2', sort_order: 2, deduction_type: 'rut', work_type: 'STAD', labor_hours: 3, housing_designation: null, line_total: 1200, unit_price: 1200, vat_amount: 300, deduction_amount: 750 }),
    ]
    const result = buildRotRutFile({
      type: 'rut',
      name: 'RUT',
      invoices: [makeRotInvoice({ deduction_total: 1000 }, items)],
      today: TODAY,
    })

    expect(result.blockers).toEqual([])
    expect(result.arenden[0]).toMatchObject({ material_kostnad: 500, ovrig_kostnad: 0 })
    expect(result.xml).toMatch(/<ns2:Stadning>\s*<ns2:AntalTimmar>3<\/ns2:AntalTimmar>\s*<ns2:Materialkostnad>500<\/ns2:Materialkostnad>/)
  })

  it('drops the öre of each amount and never states a sum below 0', () => {
    const items: HusFileItem[] = [
      makeItem({ sort_order: 0 }),
      extraRow(1, 100.4, 25.1, 'vara'),
      extraRow(2, 500, 125, null),
      extraRow(3, -800, -200, null, { description: 'Rabatt' }),
    ]
    const result = buildRotRutFile({
      type: 'rot',
      name: 'ROT',
      invoices: [makeRotInvoice({}, items)],
      today: TODAY,
    })

    expect(result.arenden[0]).toMatchObject({ material_kostnad: 125, ovrig_kostnad: 0 })
    expect(result.xml).toContain('<ns2:Ovrigkostnad>0</ns2:Ovrigkostnad>')
  })

  it('converts material and övrig kostnad of a foreign invoice with its booking rate', () => {
    const items: HusFileItem[] = [
      makeItem({ sort_order: 0, line_total: 1000, unit_price: 1000, vat_amount: 250, deduction_amount: 375, labor_hours: 10 }),
      extraRow(1, 200, 50, 'vara'),
      extraRow(2, 40, 10, null),
    ]
    const result = buildRotRutFile({
      type: 'rot',
      name: 'ROT',
      invoices: [makeRotInvoice({ currency: 'EUR', exchange_rate: 11.4, deduction_total: 375 }, items)],
      today: TODAY,
    })

    expect(result.blockers).toEqual([])
    // 250 EUR = 2 850 kr; 50 EUR = 570 kr.
    expect(result.arenden[0]).toMatchObject({ material_kostnad: 2850, ovrig_kostnad: 570 })
  })
})

/**
 * From 2027-01-01 a rot or rut begäran is Begaran.xsd V1.1
 * (skattered/begaran/1.1), laid out as Skatteverket's examples Rot_V1.1.xml
 * and Rut_V1.1.xml, with the two answers lag 2009:194 9 § 6 asks for (SFS
 * 2026:1905), mandatory in every Arende.
 */
describe('buildRotRutFile: Begaran.xsd V1.1 from 2027-01-01', () => {
  const V11_DAY = '2027-01-04'
  const UTFORARE = '165566778899'
  const answered = (invoice: Invoice, underentreprenor = true, bemanningsforetag = false) => [
    { invoice_id: invoice.id, underentreprenor, bemanningsforetag },
  ]
  const rutInvoice = (items: InvoiceItem[]) =>
    makeRotInvoice({ deduction_personnummer_encrypted: encryptPersonnummer(PNR_B) }, items)

  it("lays out a rot ärende as Skatteverket's Rot_V1.1 example, the answers last", () => {
    const invoice = makeRotInvoice()
    const result = buildRotRutFile({
      type: 'rot',
      name: 'ROT 2027-01-04',
      invoices: [invoice],
      today: V11_DAY,
      utforare: UTFORARE,
      answers: answered(invoice),
    })

    expect(result.blockers).toEqual([])
    expect(result.xml).toBe(
      [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<Begaran xmlns="http://xmls.skatteverket.se/se/skatteverket/skattered/begaran/1.1">',
        '\t<NamnPaBegaran>ROT 2027-01-04</NamnPaBegaran>',
        '\t<TypAvBegaran>ROT</TypAvBegaran>',
        `\t<Utforare>${UTFORARE}</Utforare>`,
        '\t<Arende>',
        '\t\t<FakturaNr>F-2024001</FakturaNr>',
        `\t\t<Kopare>${PNR_A}</Kopare>`,
        '\t\t<Fastighet>',
        '\t\t\t<Fastighetsbeteckning>Stockholm Vasastan 1:23</Fastighetsbeteckning>',
        '\t\t</Fastighet>',
        '\t\t<UtfortArbete>',
        '\t\t\t<TypAvUtfortArbete>BYGG</TypAvUtfortArbete>',
        '\t\t\t<AntalTimmar>25</AntalTimmar>',
        '\t\t\t<Kostnad>0</Kostnad>',
        '\t\t</UtfortArbete>',
        '\t\t<OvrigKostnad>0</OvrigKostnad>',
        '\t\t<Betalningsdatum>2026-06-20</Betalningsdatum>',
        '\t\t<Arbetskostnad>12500</Arbetskostnad>',
        '\t\t<BetaltBelopp>9500</BetaltBelopp>',
        '\t\t<BegartBelopp>3000</BegartBelopp>',
        '\t\t<Underentreprenor>true</Underentreprenor>',
        '\t\t<Bemanningsforetag>false</Bemanningsforetag>',
        '\t</Arende>',
        '</Begaran>',
      ].join('\n'),
    )
    expect(result.arenden[0].answers).toEqual({ underentreprenor: true, bemanningsforetag: false })
    expect(result.requested_total).toBe(3000)
  })

  it("states material as Kostnad per arbetsområde and övrig kostnad, as V6 does (#4814's split)", () => {
    const material: HusFileItem = {
      ...makeItem({
        id: 'material',
        sort_order: 1,
        line_total: 8000,
        unit_price: 8000,
        vat_amount: 2000,
        deduction_type: null,
        deduction_amount: 0,
        labor_hours: null,
        work_type: null,
        housing_designation: null,
      }),
      article: { type: 'vara' },
    }
    const travel = makeItem({
      id: 'travel',
      sort_order: 2,
      line_total: 400,
      unit_price: 400,
      vat_amount: 100,
      deduction_type: null,
      deduction_amount: 0,
      labor_hours: null,
      work_type: null,
      housing_designation: null,
    })
    const invoice = makeRotInvoice({}, [makeItem(), material, travel])
    const result = buildRotRutFile({
      type: 'rot',
      name: 'ROT',
      invoices: [invoice],
      today: V11_DAY,
      utforare: UTFORARE,
      answers: answered(invoice),
    })

    expect(result.blockers).toEqual([])
    expect(result.xml).toContain('<TypAvUtfortArbete>BYGG</TypAvUtfortArbete>\n\t\t\t<AntalTimmar>25</AntalTimmar>\n\t\t\t<Kostnad>10000</Kostnad>')
    expect(result.xml).toContain('<OvrigKostnad>500</OvrigKostnad>')
  })

  it('writes a schablontjänst by its type alone, and a lägenhet as LagenhetsNr and BrfOrgNr', () => {
    const tvatt = makeItem({ id: 't', deduction_type: 'rut', work_type: 'TVATT', labor_hours: null, housing_designation: null, line_total: 1952, vat_amount: 488, deduction_amount: 610 })
    const rut = rutInvoice([tvatt])
    const rutXml = buildRotRutFile({ type: 'rut', name: 'RUT', invoices: [rut], today: V11_DAY, utforare: UTFORARE, answers: answered(rut, false, false) }).xml
    expect(rutXml).toContain('<TypAvBegaran>RUT</TypAvBegaran>')
    expect(rutXml).toContain('<UtfortArbete>\n\t\t\t<TypAvUtfortArbete>TVATT_VID_TVATTINRATTNING</TypAvUtfortArbete>\n\t\t</UtfortArbete>')
    expect(rutXml).toContain('<Arbetskostnad>1220</Arbetskostnad>')
    expect(rutXml).not.toContain('<Fastighet>')

    const brf = makeRotInvoice({}, [makeItem({ housing_designation: null, apartment_number: '1101', brf_org_number: '769600-1234' })])
    const rotXml = buildRotRutFile({ type: 'rot', name: 'ROT', invoices: [brf], today: V11_DAY, utforare: UTFORARE, answers: answered(brf) }).xml
    expect(rotXml).toContain('<Fastighet>\n\t\t\t<LagenhetsNr>1101</LagenhetsNr>\n\t\t\t<BrfOrgNr>167696001234</BrfOrgNr>\n\t\t</Fastighet>')
  })

  // The values Begaran.xsd V1.1 lists for TypAvUtfortArbete, per TypAvBegaran.
  it.each([
    ['rot', 'BYGG', 'BYGG'],
    ['rot', 'EL', 'EL'],
    ['rot', 'GLAS_PLAT', 'GLASARBETE'],
    ['rot', 'MARK_DRAN', 'MARKARBETE'],
    ['rot', 'MURNING', 'MURNING'],
    ['rot', 'MALNING', 'MALNING_TAPETSERING'],
    ['rot', 'VVS', 'VVS'],
    ['rut', 'STAD', 'STADNING'],
    ['rut', 'KLAD', 'KLAD_TEXTILVARD'],
    ['rut', 'SNOSKOTTNING', 'SNOSKOTTNING'],
    ['rut', 'TRADGARD', 'TRADGARDSARBETE'],
    ['rut', 'BARNPASS', 'BARNPASSNING'],
    ['rut', 'PERSONLIG_OMS', 'PERSONLIG_OMSORG'],
    ['rut', 'FLYTT', 'FLYTTJANSTER'],
    ['rut', 'IT', 'IT_TJANSTER'],
    ['rut', 'REPARATION', 'REPARATION_VITVAROR'],
    ['rut', 'MOBLERING', 'MOBLERING'],
    ['rut', 'TILLSYN', 'TILLSYN_AV_BOSTAD'],
    ['rut', 'TRANSPORT', 'TRANSPORT_TILL_FORSALJNING'],
    ['rut', 'TVATT', 'TVATT_VID_TVATTINRATTNING'],
  ] as const)('%s %s is TypAvUtfortArbete %s', (type, workType, v11) => {
    const schablonType = workType === 'TVATT' || workType === 'TRANSPORT'
    const item = makeItem({
      deduction_type: type,
      work_type: workType,
      labor_hours: schablonType ? null : 4,
      housing_designation: type === 'rot' ? 'Stockholm Vasastan 1:23' : null,
      deduction_amount: schablonType ? 610 : type === 'rot' ? 3000 : 5000,
      line_total: schablonType ? 1952 : 10000,
      vat_amount: schablonType ? 488 : 2500,
    })
    const invoice = type === 'rot' ? makeRotInvoice({}, [item]) : rutInvoice([item])
    const result = buildRotRutFile({ type, name: 'X', invoices: [invoice], today: V11_DAY, utforare: UTFORARE, answers: answered(invoice) })
    expect(result.blockers).toEqual([])
    expect(result.xml).toContain(`<TypAvUtfortArbete>${v11}</TypAvUtfortArbete>`)
  })

  it('refuses an invoice without both answers, naming heder och samvete, and makes no file', () => {
    const invoice = makeRotInvoice()
    const result = buildRotRutFile({ type: 'rot', name: 'ROT', invoices: [invoice], today: V11_DAY, utforare: UTFORARE })
    expect(result.xml).toBeNull()
    expect(result.blockers).toEqual([expect.objectContaining({ invoice_id: invoice.id, code: 'MISSING_ANSWERS' })])
    expect(result.blockers[0].message).toContain('heder och samvete')
  })

  it('needs the utförare for a V1.1 file', () => {
    const invoice = makeRotInvoice()
    expect(() =>
      buildRotRutFile({ type: 'rot', name: 'ROT', invoices: [invoice], today: V11_DAY, answers: answered(invoice) }),
    ).toThrow(/utförare/)
  })

  it('stays V6 without answers before 2027-01-01, even when they are given', () => {
    const invoice = makeRotInvoice()
    const result = buildRotRutFile({
      type: 'rot',
      name: 'ROT',
      invoices: [invoice],
      today: '2026-12-31',
      answers: answered(invoice),
    })
    expect(result.xml).toContain('ht/begaran/6.0')
    expect(result.xml).not.toContain('Underentreprenor')
    expect(result.arenden[0].answers).toBeNull()
  })
})

/**
 * AntalTimmar: whole hours (AntalTimmarTYPE, xs:long 0-999), rounded up as
 * Skatteverket's instructions for the begäran say: "Ange hela timmar och
 * avrunda uppåt" (SKV 4551) and "Note that the number of hours is rounded
 * up" (SKV 4552).
 */
describe('begaranHours: whole hours rounded up', () => {
  it('rounds any part of an hour up', () => {
    expect(begaranHours(5.4)).toBe(6)
    expect(begaranHours(5.01)).toBe(6)
    expect(begaranHours(0.4)).toBe(1)
  })

  it('keeps a whole hour, also when the sum of parts floats a hair above it', () => {
    expect(begaranHours(5)).toBe(5)
    expect(begaranHours(2.1 + 2.9)).toBe(5)
    expect(begaranHours(0.1 + 0.2 + 0.7)).toBe(1)
  })

  it('states 0 for no hours (a schablontjänst)', () => {
    expect(begaranHours(0)).toBe(0)
  })

  it('files 0,4 hours as 1 hour instead of refusing it, in V6 and V1.1', () => {
    const invoice = makeRotInvoice({}, [makeItem({ labor_hours: 0.4 })])
    const v6 = buildRotRutFile({ type: 'rot', name: 'ROT', invoices: [invoice], today: TODAY })
    expect(v6.blockers).toEqual([])
    expect(v6.xml).toMatch(/<ns2:Bygg>\s*<ns2:AntalTimmar>1<\/ns2:AntalTimmar>/)

    const v11 = buildRotRutFile({
      type: 'rot',
      name: 'ROT',
      invoices: [invoice],
      today: '2027-01-04',
      utforare: '165566778899',
      answers: [{ invoice_id: invoice.id, underentreprenor: false, bemanningsforetag: false }],
    })
    expect(v11.blockers).toEqual([])
    expect(v11.xml).toContain('<AntalTimmar>1</AntalTimmar>')
  })
})

describe("Skatteverket's e-tjänst checks, run before the file is made", () => {
  // Skatteverket's test identity born 2012-12-12 (TEST_IDENTITIES).
  const BORN_2012 = '201212121212'
  /** A personnummer born 2008-12-31, its check digit computed so no valid number is written here. */
  const born2008 = () => `20081231123${luhnCheckDigit('081231123')}`

  it('refuses a buyer who does not turn 18 in the payment year ("Köparen ska fylla minst 18 år under betalningsåret")', () => {
    const young = makeRotInvoice({ deduction_personnummer_encrypted: encryptPersonnummer(BORN_2012) })
    const result = evaluateInvoiceForFile('rot', young, { today: TODAY })
    expect(result).toMatchObject({ ok: false, blocker: { code: 'BUYER_UNDER_18' } })
    if (!result.ok) expect(result.blocker.message).toContain('2026')
  })

  it('takes a buyer who turns 18 on the last day of the payment year', () => {
    expect(checkClaimBuyer(born2008(), '2026-01-05', null)).toEqual({ ok: true, value: null })
    expect(checkClaimBuyer(born2008(), '2025-12-31', null)).toMatchObject({ ok: false, code: 'BUYER_UNDER_18' })
  })

  it("refuses a buyer whose personnummer is the utförare's own (a sole trader's)", () => {
    const result = evaluateInvoiceForFile('rot', makeRotInvoice(), { today: TODAY, utforare: PNR_A })
    expect(result).toMatchObject({ ok: false, blocker: { code: 'BUYER_IS_UTFORARE' } })
  })

  it('takes the buyer when the utförare is a company, or its identity is not known (the e-tjänst checks it)', () => {
    expect(evaluateInvoiceForFile('rot', makeRotInvoice(), { today: TODAY, utforare: '165566778899' }).ok).toBe(true)
    expect(evaluateInvoiceForFile('rot', makeRotInvoice(), { today: TODAY, utforare: null }).ok).toBe(true)
  })

  it('refuses a BRF org number with a wrong check digit ("formellt korrekt")', () => {
    const items = [makeItem({ housing_designation: null, apartment_number: '1101', brf_org_number: '769600-1235' })]
    const result = evaluateInvoiceForFile('rot', makeRotInvoice({}, items), { today: TODAY })
    expect(result).toMatchObject({ ok: false, blocker: { code: 'INVALID_BRF_ORGNR' } })
    if (!result.ok) expect(result.blocker.message).toContain('kontrollsiffra')
  })

  it('refuses the utförare as buyer in the file too, and names the invoice', () => {
    const invoice = makeRotInvoice()
    const result = buildRotRutFile({ type: 'rot', name: 'ROT', invoices: [invoice], today: TODAY, utforare: PNR_A })
    expect(result.xml).toBeNull()
    expect(result.blockers).toEqual([expect.objectContaining({ code: 'BUYER_IS_UTFORARE', invoice_id: invoice.id })])
  })

  const paidThrough = (account: string) => ({
    payments: [{ journal_entry: { lines: [{ account_number: account, debit_amount: 9500 }, { account_number: '1510', debit_amount: 0 }] } }],
  })

  it('warns, without refusing, when the payment was booked to a kassa account (IL 67 kap. 15 a §)', () => {
    const cash = makeRotInvoice(paidThrough('1910') as unknown as Partial<Invoice>)
    expect(paidToKassaAccount(cash)).toBe(true)
    const result = buildRotRutFile({ type: 'rot', name: 'ROT', invoices: [cash], today: TODAY })
    expect(result.blockers).toHaveLength(0)
    expect(result.arenden).toHaveLength(1)
    expect(result.warnings).toEqual([expect.stringContaining('kassakonto (191x)')])
    expect(result.warnings[0]).toContain('IL 67 kap. 15 a §')
  })

  it('says nothing for a payment to the bank, or an invoice read without its payments', () => {
    expect(paidToKassaAccount(makeRotInvoice(paidThrough('1930') as unknown as Partial<Invoice>))).toBe(false)
    expect(paidToKassaAccount(makeRotInvoice())).toBe(false)
    const credited = { payments: [{ journal_entry: [{ lines: [{ account_number: '1910', debit_amount: 0 }] }] }] }
    expect(paidToKassaAccount(makeRotInvoice(credited as unknown as Partial<Invoice>))).toBe(false)
  })
})

