/**
 * A kontoplan edit that changes how the momsdeklaration reads an account
 * warns when the account has lines in a period already filed, naming those
 * periods; any other edit says nothing and reads nothing.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { VatFilingRecord } from '../filing-record'

vi.mock('../filing-record-store', () => ({ listVatFilings: vi.fn() }))
vi.mock('@/lib/reports/vat-declaration', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/reports/vat-declaration')>()),
  fetchVatAccountTotals: vi.fn(),
}))

const { listVatFilings } = await import('../filing-record-store')
const { fetchVatAccountTotals } = await import('@/lib/reports/vat-declaration')
const { accountVatChangeFiledWarning, declarationReadingOfAccount, editTouchesDeclarationReading } = await import(
  '../account-vat-change-filed'
)

const COMPANY = '00000000-0000-4000-8000-00000000c001'
const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), child: vi.fn() } as never

function filing(tax_period: string, period_start: string, period_end: string): VatFilingRecord {
  return {
    deadline_id: `d-${tax_period}`,
    period_type: 'quarterly',
    year: Number(period_start.slice(0, 4)),
    period: 1,
    tax_period,
    period_start,
    period_end,
    filed_on: period_end,
    source: 'manual',
    reference: null,
  }
}

/**
 * The declaration's totals answering a sum on the account for a period that
 * holds one of `dates`, and recording each read.
 */
function declarationTotals(dates: string[], opts: { fail?: boolean } = {}) {
  const reads: Array<{ start: string; end: string; accounts: string[] }> = []
  vi.mocked(fetchVatAccountTotals).mockImplementation(async (_sb, companyId, start, end, accounts = []) => {
    expect(companyId).toBe(COMPANY)
    reads.push({ start, end, accounts })
    if (opts.fail) throw new Error('get_vat_declaration_totals failed: boom')
    const hit = dates.some((d) => d >= start && d <= end)
    return {
      totals: new Map(hit ? [[accounts[0]!, { debit: 0, credit: 1000 }]] : []),
      settlementShapedEntries: [],
      sourceTypeCounts: {},
      countedOpeningBalances: [],
    } as never
  })
  return { supabase: {} as never, reads }
}

const SALES = {
  account_number: '3005',
  account_name: 'Försäljning tjänster',
  account_class: 3,
  default_vat_rate: null,
  default_vat_treatment: null,
  vat_box: null,
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(listVatFilings).mockResolvedValue([
    filing('2026-Q2', '2026-04-01', '2026-06-30'),
    filing('2026-Q1', '2026-01-01', '2026-03-31'),
    filing('2026-Q3', '2026-07-01', '2026-09-30'),
  ])
})

describe('declarationReadingOfAccount', () => {
  it('moves when a sales account gets a momskod', () => {
    expect(declarationReadingOfAccount(SALES)).not.toBe(
      declarationReadingOfAccount({ ...SALES, default_vat_treatment: 'standard_25', default_vat_rate: 0.25 }),
    )
  })

  it('stays when a cost account without a momskod gets another booking rate', () => {
    const cost = { ...SALES, account_number: '5410', account_name: 'Förbrukningsinventarier', account_class: 5, default_vat_rate: 0.25 }
    expect(declarationReadingOfAccount(cost)).toBe(declarationReadingOfAccount({ ...cost, default_vat_rate: 0.12 }))
  })

  it('stays when a momskod lands the account in the ruta BAS already reads it in', () => {
    const bas3001 = { ...SALES, account_number: '3001', account_name: 'Försäljning inom Sverige, 25 % moms', default_vat_rate: 0.25 }
    expect(declarationReadingOfAccount(bas3001)).toBe(
      declarationReadingOfAccount({ ...bas3001, default_vat_treatment: 'standard_25' }),
    )
    const vat2611 = { ...SALES, account_number: '2611', account_name: 'Utgående moms 25 %', account_class: 2 }
    expect(declarationReadingOfAccount(vat2611)).toBe(declarationReadingOfAccount({ ...vat2611, vat_box: '10' }))
  })

  it('stays when only the momssats of a ruta 05 account changes: the rate splits no filed ruta', () => {
    const sales = { ...SALES, account_number: '3010', default_vat_treatment: 'standard_25', default_vat_rate: 0.25 }
    expect(declarationReadingOfAccount(sales)).toBe(declarationReadingOfAccount({ ...sales, default_vat_rate: 0.12 }))
  })

  it('moves when a momskod sends the account to another ruta', () => {
    const bas3001 = { ...SALES, account_number: '3001', account_name: 'Försäljning inom Sverige, 25 % moms', default_vat_rate: 0.25 }
    expect(declarationReadingOfAccount(bas3001)).not.toBe(
      declarationReadingOfAccount({ ...bas3001, default_vat_treatment: 'export_goods', default_vat_rate: 0 }),
    )
    const vat2611 = { ...SALES, account_number: '2611', account_name: 'Utgående moms 25 %', account_class: 2 }
    expect(declarationReadingOfAccount(vat2611)).not.toBe(declarationReadingOfAccount({ ...vat2611, vat_box: '30' }))
  })

  it('moves when the momssats of a VMB account moves its margin to another group', () => {
    const vmb = { ...SALES, account_number: '3211', account_name: 'Försäljning positiv VMB 25 %', default_vat_treatment: 'vmb', default_vat_rate: 0.25 }
    expect(declarationReadingOfAccount(vmb)).toContain('ruta07')
    expect(declarationReadingOfAccount(vmb)).not.toBe(declarationReadingOfAccount({ ...vmb, default_vat_rate: 0.12 }))
  })
})

describe('editTouchesDeclarationReading', () => {
  it('counts the VAT fields on any account and the name on a sales account only', () => {
    expect(editTouchesDeclarationReading('5410', { default_vat_treatment: null })).toBe(true)
    expect(editTouchesDeclarationReading('2611', { vat_box: '10' })).toBe(true)
    expect(editTouchesDeclarationReading('3005', { account_name: 'Tjänster' })).toBe(true)
    expect(editTouchesDeclarationReading('5410', { account_name: 'Inventarier' })).toBe(false)
    expect(editTouchesDeclarationReading('3005', { description: 'x' } as never)).toBe(false)
  })
})

describe('accountVatChangeFiledWarning', () => {
  it('names the filed periods the account has lines in, earliest first', async () => {
    const { supabase, reads } = declarationTotals(['2026-02-14', '2026-08-03'])
    const warning = await accountVatChangeFiledWarning(supabase, COMPANY, log, SALES, {
      ...SALES,
      default_vat_treatment: 'standard_25',
      default_vat_rate: 0.25,
    })
    expect(warning?.code).toBe('ACCOUNT_VAT_CHANGE_FILED_PERIODS')
    expect(warning?.message_sv).toContain('Konto 3005 har bokförda rader i momsperioder som redan är deklarerade: 2026-Q1, 2026-Q3.')
    expect(warning?.message_en).toContain('2026-Q1, 2026-Q3')
    // One read of the declaration's totals per filed period, for this account.
    expect(reads).toHaveLength(3)
    for (const read of reads) expect(read.accounts).toEqual(['3005'])
  })

  it('an edit that undoes an earlier one warns too, without telling the person to change it back', async () => {
    // The check cannot know the settings a period was filed with, so it must
    // not call either side of the edit the wrong one.
    const { supabase } = declarationTotals(['2026-02-14'])
    const warning = await accountVatChangeFiledWarning(
      supabase,
      COMPANY,
      log,
      { ...SALES, default_vat_treatment: 'standard_25', default_vat_rate: 0.25 },
      SALES,
    )
    expect(warning?.code).toBe('ACCOUNT_VAT_CHANGE_FILED_PERIODS')
    expect(warning?.message_sv).toContain('Jämför momsrapporten för de perioderna med det som deklarerades.')
    expect(warning?.message_sv).not.toMatch(/ändra tillbaka/i)
    expect(warning?.message_en).not.toMatch(/change it back/i)
  })

  it('says nothing when no filed period holds a line on the account', async () => {
    const { supabase } = declarationTotals(['2026-11-02'])
    const warning = await accountVatChangeFiledWarning(supabase, COMPANY, log, SALES, { ...SALES, default_vat_treatment: 'exempt' })
    expect(warning).toBeNull()
  })

  it('reads nothing when the declaration reads the account the same way after the edit', async () => {
    const { supabase, reads } = declarationTotals(['2026-02-14'])
    const cost = { ...SALES, account_number: '5410', account_name: 'Förbrukningsinventarier', account_class: 5, default_vat_rate: 0.25 }
    expect(await accountVatChangeFiledWarning(supabase, COMPANY, log, cost, { ...cost, default_vat_rate: 0.12 })).toBeNull()
    expect(listVatFilings).not.toHaveBeenCalled()
    expect(reads).toHaveLength(0)
  })

  it('a read that fails says nothing and is logged', async () => {
    const { supabase } = declarationTotals([], { fail: true })
    const warning = await accountVatChangeFiledWarning(supabase, COMPANY, log, SALES, { ...SALES, default_vat_treatment: 'exempt' })
    expect(warning).toBeNull()
    expect((log as unknown as { warn: ReturnType<typeof vi.fn> }).warn).toHaveBeenCalled()
  })
})
