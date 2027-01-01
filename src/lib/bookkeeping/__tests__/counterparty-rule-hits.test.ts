import { describe, it, expect } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createPagedMockSupabase, makeCategorizationTemplate, makeTransaction } from '@/tests/helpers'
import { findRuleHits, normalizeCounterpartyName } from '../counterparty-templates'

const COMPANY_ID = 'company-1'

describe('findRuleHits', () => {
  it('finds the rows a paused rule would be matched to, by the tiers every row is matched by', async () => {
    const rule = makeCategorizationTemplate({
      id: '20000000-0000-4000-8000-000000000001',
      counterparty_name: normalizeCounterpartyName('Telia Sverige AB'),
      counterparty_aliases: [],
      mode: 'paused',
      is_active: false,
    })
    const { supabase } = createPagedMockSupabase({ categorization_templates: [] })
    const telia = makeTransaction({ merchant_name: 'Telia Sverige AB', amount: -500 })
    const other = makeTransaction({ merchant_name: 'Clas Ohlson', amount: -200 })

    const hits = await findRuleHits(supabase as unknown as SupabaseClient, COMPANY_ID, rule, [telia, other])

    expect([...hits.keys()]).toEqual([telia.id])
    expect(hits.get(telia.id)?.template.id).toBe(rule.id)
  })

  it('leaves a row another active rule wins with that rule', async () => {
    const rule = makeCategorizationTemplate({
      id: '20000000-0000-4000-8000-000000000002',
      counterparty_name: 'acme',
      counterparty_aliases: [],
      occurrence_count: 10,
      mode: 'paused',
      is_active: false,
    })
    const exact = makeCategorizationTemplate({
      id: '20000000-0000-4000-8000-000000000003',
      counterparty_name: 'acme konsult',
      counterparty_aliases: ['acme konsult ab'],
    })
    const { supabase } = createPagedMockSupabase({ categorization_templates: [exact] })
    const taken = makeTransaction({ merchant_name: 'ACME KONSULT AB', amount: -1000 })
    const own = makeTransaction({ merchant_name: 'ACME', amount: -300 })

    // Alone, the rule takes both rows.
    const alone = await findRuleHits(
      createPagedMockSupabase({ categorization_templates: [] }).supabase as unknown as SupabaseClient,
      COMPANY_ID,
      rule,
      [taken, own],
    )
    expect([...alone.keys()].sort()).toEqual([taken.id, own.id].sort())

    const hits = await findRuleHits(supabase as unknown as SupabaseClient, COMPANY_ID, rule, [taken, own])
    expect([...hits.keys()]).toEqual([own.id])
  })

  it('reads no other rule when the rule alone matches no row', async () => {
    const rule = makeCategorizationTemplate({ counterparty_name: 'telia', counterparty_aliases: [] })
    const { supabase, findCalls } = createPagedMockSupabase({ categorization_templates: [rule] })

    const hits = await findRuleHits(supabase as unknown as SupabaseClient, COMPANY_ID, rule, [
      makeTransaction({ merchant_name: 'Clas Ohlson', amount: -200 }),
    ])

    expect(hits.size).toBe(0)
    expect(findCalls('categorization_templates', 'select')).toEqual([])
  })

  it('reads the active rules with company scope, paged by name, and writes nothing', async () => {
    const rule = makeCategorizationTemplate({
      counterparty_name: normalizeCounterpartyName('Telia Sverige AB'),
      counterparty_aliases: [],
    })
    const { supabase, findCalls } = createPagedMockSupabase({ categorization_templates: [rule] })

    const hits = await findRuleHits(supabase as unknown as SupabaseClient, COMPANY_ID, rule, [
      makeTransaction({ merchant_name: 'Telia Sverige AB', amount: -500 }),
    ])

    expect(hits.size).toBe(1)
    expect(findCalls('categorization_templates', 'eq')).toEqual([
      ['company_id', COMPANY_ID],
      ['is_active', true],
    ])
    expect(findCalls('categorization_templates', 'order')).toEqual([['counterparty_name']])
    for (const write of ['insert', 'update', 'upsert', 'delete']) {
      expect(findCalls('categorization_templates', write)).toEqual([])
    }
  })
})
