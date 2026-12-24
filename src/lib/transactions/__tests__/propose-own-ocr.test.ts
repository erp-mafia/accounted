/**
 * proposeForTransactions and the company's own skattekonto OCR: read once for
 * the page however many sources of habit ask, and a read that fails leaves the
 * list standing with every proposal reviewed.
 */
import { describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createTableMockSupabase, makeCategorizationTemplate, makeTransaction } from '@/tests/helpers'
import { normalizeCounterpartyName } from '@/lib/bookkeeping/counterparty-templates'
import { proposeForTransactions } from '../propose'

const COMPANY = 'company-1'
const OWN = 'Inbet 1655446688087'
const SUPPLIER = 'Leverantör 1655771133592'

const row = (id: string, text: string) =>
  makeTransaction({ id, amount: -12225, merchant_name: null, description: text, original_description: text })

const learned = (text: string) =>
  makeCategorizationTemplate({
    company_id: COMPANY,
    counterparty_name: normalizeCounterpartyName(text),
    counterparty_aliases: [text.toLowerCase()],
    debit_account: '5890',
  })

function page(extensionData: { data?: unknown; error?: unknown }) {
  return createTableMockSupabase({
    mapping_rules: { data: [] },
    company_settings: { data: { org_number: '554466-8808', entity_type: 'aktiebolag' } },
    categorization_templates: { data: [learned(OWN), learned(SUPPLIER), learned('Telia Sverige AB')] },
    'rpc:booking_precedents': { data: { names: {}, bookings: {} } },
    extension_data: extensionData,
  })
}

const rows = [row('tx-own', OWN), row('tx-supplier', SUPPLIER), row('tx-telia', 'Telia Sverige AB')]
const propose = (supabase: unknown) =>
  proposeForTransactions(supabase as SupabaseClient, COMPANY, rows, { withPrecedentLines: true })
const learnedOnes = (list: Array<{ source: string }> | undefined) => (list ?? []).filter((p) => p.source === 'counterparty').length

describe("the company's own OCR in a page of proposals", () => {
  it('is read once, leads its payment to the skattekonto and leaves the supplier its habit', async () => {
    const { supabase, findCalls } = page({ data: null })
    const { proposals } = await propose(supabase)

    expect(findCalls('extension_data', 'select')).toHaveLength(1)
    expect(proposals['tx-own']![0]).toMatchObject({ template_id: 'financial_tax_account', debit_account: '1630', vat_treatment: null })
    expect(learnedOnes(proposals['tx-own'])).toBe(0)
    expect(learnedOnes(proposals['tx-supplier'])).toBe(1)
    expect(learnedOnes(proposals['tx-telia'])).toBe(1)
  })

  it('unread, leaves the list standing: no habit for a row it would have settled, and everything reviewed', async () => {
    const { supabase } = page({ error: { message: 'statement timeout', code: '57014' } })
    const { proposals, direct_booking } = await propose(supabase)

    expect(direct_booking).toEqual({ enabled: false })
    expect(learnedOnes(proposals['tx-own'])).toBe(0)
    expect(learnedOnes(proposals['tx-supplier'])).toBe(0)
    expect(learnedOnes(proposals['tx-telia'])).toBe(1)
  })
})
