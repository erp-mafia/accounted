import { describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createTableMockSupabase, makeCategorizationTemplate, makeTransaction } from '@/tests/helpers'
import { rowsWithOwnSuggestion } from '../own-suggestion'

const COMPANY = 'company-1'
const row = (id: string, merchant: string) =>
  makeTransaction({ id, amount: -299, merchant_name: merchant, description: merchant, original_description: merchant })

const rule = (over: Record<string, unknown> = {}) => ({
  id: 'rule-1',
  company_id: COMPANY,
  rule_type: 'merchant_name',
  priority: 10,
  mcc_codes: null,
  merchant_pattern: 'Nordverk',
  description_pattern: null,
  amount_min: null,
  amount_max: null,
  debit_account: '5410',
  credit_account: '1930',
  default_private: false,
  requires_review: false,
  confidence_score: 0.95,
  is_active: true,
  source: 'user_description',
  template_id: 'office_supplies_general',
  ...over,
})

async function ask(tables: Parameters<typeof createTableMockSupabase>[0]) {
  const { supabase } = createTableMockSupabase(tables)
  const own = await rowsWithOwnSuggestion(supabase as unknown as SupabaseClient, COMPANY, 'aktiebolag', [
    row('tx-nordverk', 'Nordverk'),
    row('tx-other', 'Sydbutiken'),
  ])
  return [...own]
}

const nordverk = makeCategorizationTemplate({
  id: 'tpl-1',
  company_id: COMPANY,
  counterparty_name: 'nordverk',
  counterparty_aliases: [],
  debit_account: '5410',
  credit_account: '1930',
  is_active: true,
})

/** categorization_templates is read twice: the active ones, and those the company switched off. */
const templates = (active: unknown[], off: unknown[] = []) => (calls: { method: string; args: unknown[] }[]) => ({
  data: calls.some((c) => c.method === 'eq' && c.args[0] === 'is_active' && c.args[1] === false) ? off : active,
})

describe('rowsWithOwnSuggestion', () => {
  it('names the row a learned counterpart matches', async () => {
    expect(await ask({ categorization_templates: templates([nordverk]), mapping_rules: { data: [] } })).toEqual(['tx-nordverk'])
  })

  it('names the row a mapping rule of the company proposes for', async () => {
    expect(await ask({ categorization_templates: templates([]), mapping_rules: { data: [rule()] } })).toEqual(['tx-nordverk'])
  })

  it('names none when the company has neither, or switched the learned one off', async () => {
    expect(await ask({ categorization_templates: templates([]), mapping_rules: { data: [] } })).toEqual([])
    expect(
      await ask({
        categorization_templates: templates([], [{ ...nordverk, is_active: false }]),
        mapping_rules: { data: [rule({ source: 'auto' })] },
      }),
    ).toEqual([])
  })

  it('fails when the rules cannot be read, instead of answering none', async () => {
    await expect(
      ask({ categorization_templates: templates([]), mapping_rules: { data: null, error: { message: 'timeout' } } }),
    ).rejects.toThrow('mapping rules failed')
  })
})
