import { describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createTableMockSupabase, makeTransaction } from '@/tests/helpers'
import { companySkattekontoOcr, ownSkattekontoOcrFor } from '../own-skattekonto-ocr'

const COMPANY = 'company-1'
const OWN_OCR = '1655446688087'
const REPORTED_OCR = '1655771133592'

type Tables = NonNullable<Parameters<typeof createTableMockSupabase>[0]>

function company(over: Tables = {}) {
  const { supabase, calls, findCall } = createTableMockSupabase({
    extension_data: { data: null },
    company_settings: { data: { org_number: '554466-8808', entity_type: 'aktiebolag' } },
    ...over,
  })
  return { client: supabase as unknown as SupabaseClient, calls, findCall }
}

const row = (text: string, amount = -12225) =>
  makeTransaction({ amount, merchant_name: null, description: text, original_description: text })

describe('companySkattekontoOcr', () => {
  it("is derived from the company's number", async () => {
    await expect(companySkattekontoOcr(company().client, COMPANY)).resolves.toBe(OWN_OCR)
  })

  it('is the one Skatteverket reported when there is one', async () => {
    const { client } = company({ extension_data: { data: { value: { saldo: { ocrNummer: REPORTED_OCR } } } } })
    await expect(companySkattekontoOcr(client, COMPANY)).resolves.toBe(REPORTED_OCR)
  })

  it.each(['18', '5544668808'])('is never a shorter number from the snapshot (%s), which other rows hold too', async (ocrNummer) => {
    const { client } = company({ extension_data: { data: { value: { saldo: { ocrNummer } } } } })
    await expect(companySkattekontoOcr(client, COMPANY)).resolves.toBe(OWN_OCR)
  })

  it("carries the owner's century for an enskild firma", async () => {
    const { client } = company({ company_settings: { data: { org_number: '19850716-2389', entity_type: 'enskild_firma' } } })
    await expect(companySkattekontoOcr(client, COMPANY)).resolves.toMatch(/^198507162389\d$/)
  })

  it('is null for a company without a number, or with one that does not fit its legal form', async () => {
    const none = company({
      company_settings: { data: { org_number: null, entity_type: 'aktiebolag' } },
      companies: { data: { org_number: null, entity_type: 'aktiebolag' } },
    })
    await expect(companySkattekontoOcr(none.client, COMPANY)).resolves.toBeNull()
    const misfit = company({ company_settings: { data: { org_number: '850716-2389', entity_type: 'aktiebolag' } } })
    await expect(companySkattekontoOcr(misfit.client, COMPANY)).resolves.toBeNull()
  })

  it('throws when a read fails: not knowing is not "no OCR"', async () => {
    const error = { message: 'statement timeout', code: '57014' }
    await expect(companySkattekontoOcr(company({ extension_data: { error } }).client, COMPANY)).rejects.toBeDefined()
    await expect(companySkattekontoOcr(company({ company_settings: { error } }).client, COMPANY)).rejects.toBeDefined()
  })
})

describe('ownSkattekontoOcrFor', () => {
  it('reads nothing for rows it cannot say anything about', async () => {
    const { client, calls } = company()
    await expect(
      ownSkattekontoOcrFor(client, COMPANY, [row('TELIA SVERIGE AB'), row(`SKATTEVERKET ${OWN_OCR}`), row(OWN_OCR, 12225)]),
    ).resolves.toBeNull()
    await expect(ownSkattekontoOcrFor(client, COMPANY, [])).resolves.toBeNull()
    expect(calls).toEqual([])
  })

  it("reads the company's own for a row whose text holds a number that could be one", async () => {
    const { client, findCall } = company()
    await expect(ownSkattekontoOcrFor(client, COMPANY, [row('TELIA SVERIGE AB'), row(OWN_OCR)])).resolves.toBe(OWN_OCR)
    expect(findCall('company_settings', 'eq')).toEqual(['company_id', COMPANY])
  })

  it('hands back what the caller already read, with no read of its own', async () => {
    const { client, calls } = company()
    await expect(ownSkattekontoOcrFor(client, COMPANY, [row(OWN_OCR)], REPORTED_OCR)).resolves.toBe(REPORTED_OCR)
    await expect(ownSkattekontoOcrFor(client, COMPANY, [row(OWN_OCR)], null)).resolves.toBeNull()
    expect(calls).toEqual([])
  })
})
