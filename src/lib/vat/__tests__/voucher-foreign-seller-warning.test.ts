/**
 * The warning for typed lines booked on an underlag from a seller abroad
 * (../voucher-foreign-seller-warning.ts): no reverse charge on the cost, or a
 * box the seller's region cannot have. The seller is read off the underlag
 * only, by sellerCountry.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/reports/vat-revenue-accounts', () => ({
  fetchDynamicVatAccounts: vi.fn(),
}))

import { fetchDynamicVatAccounts } from '@/lib/reports/vat-revenue-accounts'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { VAT_ACCOUNT_TABLE } from '../moms-box-mapping'
import {
  foreignSellerOfUnderlag,
  foreignSellerVatFinding,
  foreignSellerVoucherWarnings,
  type ForeignSeller,
} from '../voucher-foreign-seller-warning'

const GERMAN_SELLER = { supplier: { vatNumber: 'DE123456789', address: 'Hauptstr. 1, 10117 Berlin' } }
const US_SELLER = { supplier: { vatNumber: null, address: '548 Market St, San Francisco, CA 94104' } }
const SWEDISH_SELLER = { supplier: { orgNumber: '556677-8899', address: 'Storgatan 1, 111 22 Stockholm' } }

const EU: ForeignSeller = { country: 'DE', region: 'eu', chargedVat: 0 }
const NON_EU: ForeignSeller = { country: 'US', region: 'non_eu', chargedVat: 0 }

const line = (account_number: string, debit_amount: number, credit_amount = 0) => ({ account_number, debit_amount, credit_amount })
const basBox = (account: string) => VAT_ACCOUNT_TABLE[account]?.box ?? null

/** A SaaS subscription of 1 000 kr booked as reverse charge in the given basis account. */
const reverseCharged = (basis: string) => [
  line('5420', 1000),
  line('2645', 250),
  line('2614', 0, 250),
  line(basis, 1000),
  line('4598', 0, 1000),
  line('1930', 0, 1000),
]

describe('foreignSellerOfUnderlag', () => {
  it('reads the seller by its VAT number, then its address', () => {
    expect(foreignSellerOfUnderlag([GERMAN_SELLER])).toEqual({ country: 'DE', region: 'eu', chargedVat: 0 })
    expect(foreignSellerOfUnderlag([US_SELLER])).toEqual({ country: 'US', region: 'non_eu', chargedVat: 0 })
  })

  it('answers no seller for a Swedish one, an unreadable one, or none', () => {
    expect(foreignSellerOfUnderlag([SWEDISH_SELLER])).toBeNull()
    expect(foreignSellerOfUnderlag([{ supplier: { address: 'Okänd väg' } }])).toBeNull()
    expect(foreignSellerOfUnderlag([null, 'not a reading'])).toBeNull()
    expect(foreignSellerOfUnderlag([])).toBeNull()
  })

  it('answers no seller when the underlag disagree, or one of them is Swedish', () => {
    expect(foreignSellerOfUnderlag([GERMAN_SELLER, US_SELLER])).toBeNull()
    expect(foreignSellerOfUnderlag([GERMAN_SELLER, SWEDISH_SELLER])).toBeNull()
  })

  it('carries the VAT the seller charged on the underlag', () => {
    expect(foreignSellerOfUnderlag([{ ...GERMAN_SELLER, totals: { vatAmount: 190 } }])?.chargedVat).toBe(190)
  })
})

describe('foreignSellerVatFinding', () => {
  it('finds a cost from a seller abroad with no reverse charge', () => {
    expect(foreignSellerVatFinding([line('5420', 1000), line('1930', 0, 1000)], EU, basBox)).toEqual({
      kind: 'no_reverse_charge',
      seller: EU,
      costAccounts: ['5420'],
    })
  })

  it('finds the seller\'s VAT booked as Swedish input VAT as no reverse charge', () => {
    const finding = foreignSellerVatFinding([line('5420', 800), line('2641', 200), line('1930', 0, 1000)], NON_EU, basBox)
    expect(finding?.kind).toBe('no_reverse_charge')
  })

  it('passes a reverse charge in the box of the seller\'s region', () => {
    expect(foreignSellerVatFinding(reverseCharged('4535'), EU, basBox)).toBeNull()
    expect(foreignSellerVatFinding(reverseCharged('4531'), NON_EU, basBox)).toBeNull()
  })

  it('finds a seller in another EU country declared in ruta 22', () => {
    expect(foreignSellerVatFinding(reverseCharged('4531'), EU, basBox)).toEqual({
      kind: 'wrong_box',
      seller: EU,
      box: '22',
      accounts: ['4531'],
    })
  })

  it('finds a seller outside the EU declared in ruta 20, the box of EU goods', () => {
    expect(foreignSellerVatFinding(reverseCharged('4515'), NON_EU, basBox)?.kind).toBe('wrong_box')
  })

  it('finds a seller outside the EU declared in ruta 21, the box of services from another EU country', () => {
    expect(foreignSellerVatFinding(reverseCharged('4535'), NON_EU, basBox)).toEqual({
      kind: 'wrong_box',
      seller: NON_EU,
      box: '21',
      accounts: ['4535'],
    })
  })

  it('leaves an underlag that shows the seller\'s VAT to the person (a hotel abroad, VAT charged in error)', () => {
    const seller = { ...EU, chargedVat: 190 }
    expect(foreignSellerVatFinding([line('5800', 1190), line('1930', 0, 1190)], seller, basBox)).toBeNull()
  })

  it('reads a cost account with its own reverse-charge momskod as a reverse charge', () => {
    const boxOf = (account: string) => (account === '5421' ? '21' : basBox(account))
    expect(foreignSellerVatFinding([line('5421', 1000), line('1930', 0, 1000)], EU, boxOf)).toBeNull()
  })

  it('passes an import declared in ruta 50 and a verifikat without a cost', () => {
    expect(foreignSellerVatFinding([line('4010', 1000), line('4545', 1000), line('4598', 0, 1000), line('2440', 0, 1000)], NON_EU, basBox)).toBeNull()
    expect(foreignSellerVatFinding([line('2440', 1000), line('1930', 0, 1000)], EU, basBox)).toBeNull()
  })
})

describe('foreignSellerVoucherWarnings', () => {
  const supabase = {} as never
  const log = { warn: vi.fn() }

  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(fetchDynamicVatAccounts).mockResolvedValue({
      accounts: [],
      mappingByAccount: new Map(),
      explicitAccounts: new Set(),
    } as never)
  })

  it('reads nothing without a foreign underlag', async () => {
    await expect(foreignSellerVoucherWarnings(supabase, 'company-1', [line('5420', 1000), line('1930', 0, 1000)], [], log)).resolves.toEqual([])
    await expect(foreignSellerVoucherWarnings(supabase, 'company-1', [line('5420', 1000), line('1930', 0, 1000)], [SWEDISH_SELLER], log)).resolves.toEqual([])
    expect(fetchDynamicVatAccounts).not.toHaveBeenCalled()
  })

  it('warns about a German SaaS receipt booked without reverse charge, naming the country and both EU boxes', async () => {
    const [warning] = await foreignSellerVoucherWarnings(supabase, 'company-1', [line('5420', 1000), line('1930', 0, 1000)], [GERMAN_SELLER], log)
    expect(warning.code).toBe('FOREIGN_SELLER_REVERSE_CHARGE')
    expect(warning.message_sv).toContain('Tyskland')
    // Goods from another EU country are a reverse charge too (ruta 20), never an exception to confirm.
    expect(warning.message_sv).toContain('tjänst från ett annat EU-land redovisas med omvänd moms i ruta 21 och varor från ett annat EU-land i ruta 20')
    expect(warning.message_sv).not.toMatch(/varor som är import|eller varor/)
    expect(warning.message_en).toContain('ruta 20')
    expect(warning.details).toMatchObject({
      reason: 'no_reverse_charge',
      seller_country: 'DE',
      expected_box: '21',
      expected_box_goods: '20',
      cost_accounts: ['5420'],
    })
  })

  it('warns about a receipt from outside the EU with ruta 22 for a service and import for goods', async () => {
    const [warning] = await foreignSellerVoucherWarnings(supabase, 'company-1', [line('5420', 1000), line('1930', 0, 1000)], [US_SELLER], log)
    expect(warning.message_sv).toContain('ruta 22')
    expect(warning.message_sv).toContain('Varor från ett land utanför EU är import')
    expect(warning.message_sv).toContain('varor som är import')
    expect(warning.message_sv).not.toContain('ruta 21')
    expect(warning.message_en).toContain('an import')
    expect(warning.details).toMatchObject({ seller_region: 'non_eu', expected_box: '22', expected_box_goods: '50' })
  })

  it('warns about a seller outside the EU declared in ruta 21', async () => {
    const [warning] = await foreignSellerVoucherWarnings(supabase, 'company-1', reverseCharged('4535'), [US_SELLER], log)
    expect(warning.details).toMatchObject({ reason: 'wrong_box', reported_box: '21', accounts: ['4535'] })
    expect(warning.message_sv).toContain('som gäller tjänster från ett annat EU-land')
    expect(warning.message_sv).toContain('ruta 22')
  })

  it('warns about an EU seller declared in ruta 22', async () => {
    const [warning] = await foreignSellerVoucherWarnings(supabase, 'company-1', reverseCharged('4531'), [GERMAN_SELLER], log)
    expect(warning.details).toMatchObject({ reason: 'wrong_box', reported_box: '22', accounts: ['4531'] })
    expect(warning.message_sv).toContain('ruta 21')
  })

  it('reads the box a company account declares by its own momskod', async () => {
    vi.mocked(fetchDynamicVatAccounts).mockResolvedValue({
      accounts: ['5421'],
      mappingByAccount: new Map([['5421', { box: 'ruta21', side: 'debit' }]]),
      explicitAccounts: new Set(['5421']),
    } as never)
    await expect(foreignSellerVoucherWarnings(supabase, 'company-1', [line('5421', 1000), line('1930', 0, 1000)], [GERMAN_SELLER], log)).resolves.toEqual([])
  })

  // 1 000 of goods bought in the Netherlands, 21 % owed by the company itself.
  const dutchReverseCharge = [line('4010', 1000), line('2682', 210), line('2681', 0, 210), line('1930', 0, 1000)]
  const booksWith = (accounts: string[]) => {
    const db = createQueuedMockSupabase()
    db.enqueue({ data: accounts.map((account_number) => ({ account_number, registration: { country: 'NL' } })) })
    return db.supabase as never
  }

  it('says nothing about a purchase whose VAT the company accounts for under a registration in another country', async () => {
    await expect(foreignSellerVoucherWarnings(booksWith(['2681', '2682']), 'company-1', dutchReverseCharge, [GERMAN_SELLER], log)).resolves.toEqual([])
  })

  it('still warns when no registration has the accounts', async () => {
    const [warning] = await foreignSellerVoucherWarnings(booksWith([]), 'company-1', dutchReverseCharge, [GERMAN_SELLER], log)
    expect(warning.details).toMatchObject({ reason: 'no_reverse_charge', cost_accounts: ['4010'] })
  })

  it('still warns about a Swedish box the seller cannot have, whatever else the verifikat books', async () => {
    const [warning] = await foreignSellerVoucherWarnings(
      booksWith(['2681', '2682']), 'company-1', [...reverseCharged('4531'), ...dutchReverseCharge], [GERMAN_SELLER], log,
    )
    expect(warning.details).toMatchObject({ reason: 'wrong_box', reported_box: '22' })
  })

  it('answers no warning when the accounts cannot be read, and logs it', async () => {
    vi.mocked(fetchDynamicVatAccounts).mockRejectedValue(new Error('read failed'))
    await expect(foreignSellerVoucherWarnings(supabase, 'company-1', [line('5420', 1000), line('1930', 0, 1000)], [GERMAN_SELLER], log)).resolves.toEqual([])
    expect(log.warn).toHaveBeenCalledTimes(1)
  })
})
