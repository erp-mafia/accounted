import { describe, expect, it } from 'vitest'
import type { Invoice, InvoiceItem, StoredDeductionBuyer } from '@/types'
import { makeInvoice } from '@/tests/helpers'
import { encryptPersonnummer } from '@/lib/salary/personnummer'
import { DEDUCTION_BUYER_ERRORS } from '../deduction-buyers'
import { shownDeductionBuyers } from '../deduction-buyers-stored'
import { buildGronTeknikFile } from '../gron-teknik-file'
import { buildRotRutFile, evaluateInvoiceForFile } from '../rot-rut-file'

/**
 * An invoice several buyers share, all the way to the begäran: one ärende per
 * buyer with the same FakturaNr, and the kronor the invoice stated for each.
 */
const A = '199001012385'
const B = '199604102393'
const C = '198406012388'
const TODAY = '2026-12-27'
const V11 = '2027-01-15'

const buyer = (name: string, number: string, share_bp: number | null = null): StoredDeductionBuyer => ({
  id: `id-${name}`,
  name,
  personnummer_encrypted: encryptPersonnummer(number),
  personnummer_last4: number.slice(-4),
  share_bp,
})

function item(overrides: Partial<InvoiceItem> = {}): InvoiceItem {
  return {
    id: 'item-1',
    invoice_id: 'invoice-1',
    sort_order: 0,
    line_type: 'product',
    description: 'Arbete',
    quantity: 1,
    unit: 'tim',
    unit_price: 20000,
    line_total: 20000,
    vat_rate: 25,
    vat_amount: 5000,
    deduction_type: 'rut',
    deduction_amount: 12500,
    labor_hours: 50,
    work_type: 'STAD',
    housing_designation: 'Stockholm Vasastan 1:23',
    apartment_number: null,
    brf_org_number: null,
    created_at: '2026-06-01T00:00:00Z',
    ...overrides,
  }
}

function shared(buyers: StoredDeductionBuyer[], items: InvoiceItem[], overrides: Partial<Invoice> = {}): Invoice {
  return makeInvoice({
    id: 'invoice-1',
    invoice_number: '21',
    status: 'paid',
    paid_at: '2026-12-20T10:00:00Z',
    currency: 'SEK',
    deduction_total: items.reduce((sum, i) => sum + (i.deduction_amount ?? 0), 0),
    deduction_personnummer_encrypted: null,
    deduction_personnummer_last4: null,
    deduction_buyers: buyers,
    items,
    ...overrides,
  })
}

const values = (xml: string | null, tag: string) =>
  [...(xml ?? '').matchAll(new RegExp(`<(?:\\w+:)?${tag}>([^<]*)<`, 'g'))].map((match) => match[1])
const unflagged = { deduction_type: null, deduction_amount: 0, labor_hours: null, work_type: null }

describe('the 999 hours of an ärende', () => {
  const long = { labor_hours: 1200 }

  it("are each buyer's, not the invoice's", () => {
    const rut = (buyers: StoredDeductionBuyer[]) =>
      buildRotRutFile({ type: 'rut', name: 'RUT', invoices: [shared(buyers, [item(long)])], today: TODAY })
    expect(rut([buyer('Kim', A), buyer('Alex', B)]).arenden).toHaveLength(2)
    expect(rut([buyer('Kim', A, 9000), buyer('Alex', B, 1000)]).blockers[0]).toMatchObject({ code: 'HOURS_OUT_OF_RANGE' })
    const solar = item({ ...long, deduction_type: 'gron_teknik', work_type: 'INSTALLATION_SOLCELLER', deduction_amount: 3750 })
    const gron = (buyers: StoredDeductionBuyer[]) =>
      buildGronTeknikFile({ name: 'GT', invoices: [shared(buyers, [solar])], today: TODAY, utforare: '165566778899' })
    expect(values(gron([buyer('Kim', A), buyer('Alex', B)]).xml, 'AntalTimmar')).toEqual(['600', '600'])
    expect(gron([buyer('Kim', A, 9000), buyer('Alex', B, 1000)]).blockers[0]).toMatchObject({ code: 'HOURS_OUT_OF_RANGE' })
  })
})

describe('a ROT or RUT file for an invoice several buyers share', () => {
  it("states Skatteverket's own example of two spouses", () => {
    // Manual för e-tjänsten Rot och rut, pages 17-18: invoice 21, 50 hours,
    // 25 000 kr of work, 9 375 kr material and 625 kr other costs, halved.
    const invoice = shared(
      [buyer('Kim', A), buyer('Alex', B)],
      [
        item(),
        item({ id: 'material', ...unflagged, line_total: 7500, vat_amount: 1875, article: { type: 'vara' } } as Partial<InvoiceItem>),
        item({ id: 'travel', ...unflagged, line_total: 500, vat_amount: 125 }),
      ],
    )
    const file = buildRotRutFile({ type: 'rut', name: 'RUT', invoices: [invoice], today: TODAY })
    expect(file.blockers).toEqual([])
    expect(values(file.xml, 'Kopare')).toEqual([A, B])
    expect(values(file.xml, 'FakturaNr')).toEqual(['21', '21'])
    expect(values(file.xml, 'AntalTimmar')).toEqual(['25', '25'])
    expect(values(file.xml, 'PrisForArbete')).toEqual(['12500', '12500'])
    expect(values(file.xml, 'BetaltBelopp')).toEqual(['6250', '6250'])
    expect(values(file.xml, 'BegartBelopp')).toEqual(['6250', '6250'])
    expect(values(file.xml, 'Materialkostnad')).toEqual(['4688', '4687'])
    expect(values(file.xml, 'Ovrigkostnad')).toEqual(['313', '312'])
    expect(file.requested_total).toBe(12500)
    expect(file.arenden.map((arende) => arende.personnummer_last4)).toEqual(['2385', '2393'])
  })

  it('asks for exactly the kronor the invoice stated for each buyer', () => {
    // 8 127 kr of ROT credits 2 438 kr, which cannot be halved within 7 §.
    const rows = [item({ deduction_type: 'rot', work_type: 'BYGG', line_total: 6501.6, vat_amount: 1625.4, deduction_amount: 2438 })]
    for (const buyers of [
      [buyer('Kim', A), buyer('Alex', B)],
      [buyer('Kim', A), buyer('Alex', B), buyer('Sam', C)],
      [buyer('Kim', A, 7000), buyer('Alex', B, 3000)],
    ]) {
      const invoice = shared(buyers, rows)
      const printed = shownDeductionBuyers(invoice, rows)!.map((b) => b.amount)
      const file = buildRotRutFile({ type: 'rot', name: 'ROT', invoices: [invoice], today: TODAY })
      expect(values(file.xml, 'BegartBelopp').map(Number)).toEqual(printed)
      expect(file.requested_total).toBe(2438)
      file.arenden.forEach((a) => expect(a.begart_belopp * 7).toBeLessThanOrEqual(a.betalt_belopp * 3))
    }
  })

  it('states the property and rounds each buyer\'s hours up, never to nothing', () => {
    const rows = [item({ deduction_type: 'rot', work_type: 'BYGG', deduction_amount: 7500, labor_hours: 1 })]
    const file = buildRotRutFile({ type: 'rot', name: 'ROT', invoices: [shared([buyer('Kim', A), buyer('Alex', B)], rows)], today: TODAY })
    expect(values(file.xml, 'AntalTimmar')).toEqual(['1', '1'])
    expect(values(file.xml, 'Fastighetsbeteckning')).toHaveLength(2)
  })

  it("repeats the invoice's two answers on every ärende from 2027", () => {
    const invoice = shared([buyer('Kim', A), buyer('Alex', B)], [item()], { paid_at: '2027-01-10T10:00:00Z' })
    const file = buildRotRutFile({
      type: 'rut',
      name: 'RUT',
      invoices: [invoice],
      today: V11,
      utforare: '165566778899',
      answers: [{ invoice_id: 'invoice-1', underentreprenor: true, bemanningsforetag: false }],
    })
    expect(file.blockers).toEqual([])
    expect(file.arenden).toHaveLength(2)
    const answers = { underentreprenor: true, bemanningsforetag: false }
    expect(file.arenden.map((arende) => arende.answers)).toEqual([answers, answers])
  })

  it('counts every buyer towards the 100 ärenden, and never splits an invoice between files', () => {
    const invoices = Array.from({ length: 51 }, (_, i) =>
      shared([buyer('Kim', A), buyer('Alex', B)], [item()], { id: `invoice-${i}`, invoice_number: String(i + 1) }),
    )
    const file = buildRotRutFile({ type: 'rut', name: 'RUT', invoices, today: TODAY })
    expect(file.arenden).toHaveLength(100)
    expect(file.blockers.map((blocker) => [blocker.invoice_id, blocker.code])).toEqual([['invoice-50', 'TOO_MANY_CASES']])
  })

  it('holds both buyers to the rules of the e-tjänst, by name', () => {
    const evaluate = (second: string, overrides: Partial<Invoice> = {}, utforare?: string) =>
      evaluateInvoiceForFile('rut', shared([buyer('Kim', A), buyer('Alex', second)], [item()], overrides), { today: TODAY, utforare })
    const child = evaluate('201212121212')
    expect(!child.ok && child.blocker.message).toMatch(/^Alex: /)
    const self = evaluate(B, {}, B)
    expect(!self.ok && self.blocker.message).toMatch(/^Alex: /)
    const euro = evaluate(B, { currency: 'EUR', exchange_rate: 11 })
    expect(!euro.ok && euro.blocker).toMatchObject({ code: 'FOREIGN_CURRENCY', message: DEDUCTION_BUYER_ERRORS.currency })
  })

  it('blocks on a number that cannot be read, naming whose', () => {
    const broken = { ...buyer('Alex', B), personnummer_encrypted: 'broken' }
    const result = evaluateInvoiceForFile('rut', shared([buyer('Kim', A), broken], [item()]), { today: TODAY })
    expect(!result.ok && result.blocker).toMatchObject({ code: 'PERSONNUMMER_UNREADABLE' })
    expect(!result.ok && result.blocker.message).toContain('Alex')
  })

  it('has one ärende as before for one buyer', () => {
    const invoice = shared([], [item()], { deduction_buyers: null, deduction_personnummer_encrypted: encryptPersonnummer(A) })
    const result = evaluateInvoiceForFile('rut', invoice, { today: TODAY })
    expect(result.ok && result.arenden).toEqual(result.ok && [result.value])
    expect(result.ok && 'buyers' in result).toBe(false)
  })
})

describe('a grön teknik file for an invoice two buyers share', () => {
  const solar = (overrides: Partial<InvoiceItem> = {}) =>
    item({ deduction_type: 'gron_teknik', work_type: 'INSTALLATION_SOLCELLER', line_total: 80004, vat_amount: 20001, deduction_amount: 15000, labor_hours: 31, ...overrides })
  const battery = solar({ id: 'battery', work_type: 'INSTALLATION_LAGRING', line_total: 40000, vat_amount: 10000, deduction_amount: 25000, labor_hours: 8 })
  const travel = item({ id: 'travel', ...unflagged, line_total: 800.8, vat_amount: 200.2 })

  it('has one ärende per buyer and installation type, each with its own part', () => {
    const invoice = shared([buyer('Kim', A), buyer('Alex', B)], [solar(), battery, travel])
    const file = buildGronTeknikFile({ name: 'GT', invoices: [invoice], today: TODAY, utforare: '165566778899' })
    expect(file.blockers).toEqual([])
    expect(values(file.xml, 'Kopare')).toEqual([A, A, B, B])
    const begart = values(file.xml, 'BegartBelopp').map(Number)
    const betalt = values(file.xml, 'BetaltBelopp').map(Number)
    expect(begart).toEqual([7500, 12500, 7500, 12500])
    // 7 §: three seventeenths of what the buyer paid for solar cells, the same amount for a battery.
    ;[0, 2].forEach((i) => expect(begart[i] * 17).toBeLessThanOrEqual(betalt[i] * 3))
    ;[1, 3].forEach((i) => expect(begart[i]).toBeLessThanOrEqual(betalt[i]))
    expect(values(file.xml, 'Kostnad').map(Number).reduce((sum, cost) => sum + cost, 0)).toBe(150005)
    // Stated once per buyer, and 1 001 kr in all.
    expect(values(file.xml, 'OvrigKostnad')).toEqual(['501', '0', '500', '0'])
    const printed = shownDeductionBuyers(invoice, invoice.items!)!.map((b) => b.amount)
    expect(printed).toEqual([begart[0] + begart[1], begart[2] + begart[3]])
  })

  it('holds each buyer to the yearly ceiling of 50 000 kr, not the invoice', () => {
    const big = solar({ work_type: 'INSTALLATION_LAGRING', line_total: 160000, vat_amount: 40000, deduction_amount: 80000 })
    const warningsFor = (buyers: StoredDeductionBuyer[]) =>
      buildGronTeknikFile({ name: 'GT', invoices: [shared(buyers, [big])], today: TODAY, utforare: '165566778899' }).warnings
    expect(warningsFor([buyer('Kim', A), buyer('Alex', B)]).filter((w) => w.includes('årsmaximum'))).toEqual([])
    const uneven = warningsFor([buyer('Kim', A, 7000), buyer('Alex', B, 3000)]).filter((w) => w.includes('årsmaximum'))
    expect(uneven).toHaveLength(1)
    expect(uneven[0]).toContain('Kim: ')
  })
})
