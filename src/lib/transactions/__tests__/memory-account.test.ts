/**
 * The account the company's saved memory names for a bank row
 * (../memory-account.ts): which numbers in a fact are accounts, when a fact
 * speaks of a row, and that the facts must name exactly one account between
 * them, in the company's chart and off the bank side.
 */
import { describe, expect, it } from 'vitest'
import { createTableMockSupabase, makeTransaction } from '@/tests/helpers'
import type { SupabaseClient } from '@supabase/supabase-js'
import {
  accountNumbersIn,
  factsNamingRows,
  memoryAccountsFor,
  memoryProposal,
  type MemoryFact,
} from '../memory-account'
import { leadWithMemory } from '../propose'
import { booksWithoutReview } from '../direct-booking'
import { agentBookingFor, accountProposal, categorizeBodyFor, proposalFromTemplate, whyTextSv } from '@/lib/bookkeeping/proposal'
import { getTemplateById } from '@/lib/bookkeeping/booking-templates'
import { offeredSuggestions } from '@/lib/suggestion-log/classify'
import { candidateFromProposal } from '@/lib/agent/categorize/candidates'

const COMPANY = 'company-1'

const row = (id: string, text: string, over: Parameters<typeof makeTransaction>[0] = {}) =>
  makeTransaction({ id, amount: -500, description: text, original_description: text, merchant_name: null, cash_account_id: 'cash-bank', ...over })

const fact = (id: string, content: string): MemoryFact => ({ id, content })

describe('accountNumbersIn', () => {
  it('reads the accounts of a booking and leaves out dates, ids and amounts', () => {
    expect(
      accountNumbersIn(
        'Resan 2026-10-26–2026-11-06: utlandstraktamente 10 280,20 kr per person (dokument 378b16c6-0ea3-4d31-a35b-12cfc0c248b6). ' +
          'Varje utbetalning bokas 7323 D / 1930 K.',
      ),
    ).toEqual(['7323', '1930'])
  })

  it('leaves out an amount, a share, a count and a number inside a longer one', () => {
    expect(accountNumbersIn('Hyran 5010 kr, avgiften 2280 SEK, rabatt 1500 %, 1000 st pennor, 1250,50 per månad, faktura 0008277915')).toEqual([])
  })

  it('leaves out organisation, personal and giro numbers', () => {
    expect(accountNumbersIn('Leverantören 556677-8899 betalas till bankgiro 5050-1055')).toEqual([])
  })

  it('counts a number from 2000 to 2099 only where the text books it', () => {
    expect(accountNumbersIn('Decemberlönen 2026 för den anställda, sedan 2019 samma belopp')).toEqual([])
    expect(accountNumbersIn('Överföringar till ägarens privatkonto bokas på 2013')).toEqual(['2013'])
    expect(accountNumbersIn('Lånet från ägaren: 1930 D / 2893 K')).toEqual(['1930', '2893'])
    expect(accountNumbersIn('Debiterad preliminärskatt bokas alltid 2518 (debet) mot 1630 (kredit)')).toEqual(['2518', '1630'])
  })
})

describe('factsNamingRows', () => {
  it('finds the row\'s name inside a Swedish compound of the fact', () => {
    const named = factsNamingRows([row('tx-1', 'Traktamente P')], [fact('f-1', 'Skattefritt utlandstraktamente bokas 7323 D / 1930 K')], null)
    expect(named.get('tx-1')).toEqual([{ id: 'f-1', numbers: ['7323', '1930'] }])
  })

  it('needs every word that names the counterparty, and a short one as a whole word', () => {
    const facts = [fact('f-1', 'Tools bokas på 5410'), fact('f-2', 'SHB LIV är tjänstepension, premien bokas på 7412')]
    const named = factsNamingRows([row('tx-1', 'Nordic Tools'), row('tx-2', 'SHB LIV'), row('tx-3', 'SHBX LIVET')], facts, null)
    expect([...named.keys()]).toEqual(['tx-2'])
  })

  it("leaves a payment only the company's own OCR names alone", () => {
    const rows = [row('tx-1', 'Inbet 1655446688087')]
    const facts = [fact('f-1', 'Inbet 1655446688087 bokas på 6570')]
    expect(factsNamingRows(rows, facts, null).has('tx-1')).toBe(true)
    expect(factsNamingRows(rows, facts, '1655446688087').size).toBe(0)
  })

  it('leaves a payment to Skatteverket, a fact with no number and a text that names no one alone', () => {
    const facts = [fact('f-1', 'Skatteverket och internetbetalningar bokas på 6570'), fact('f-2', 'Telia är vår operatör')]
    const named = factsNamingRows(
      [row('tx-1', 'Skatteverket'), row('tx-2', 'Telia'), row('tx-3', 'INTERNET BET 4')],
      facts,
      null,
    )
    expect(named.size).toBe(0)
  })
})

describe('memoryAccountsFor', () => {
  const chart = [
    { account_number: '7323', account_name: 'Skattefria traktamenten, utlandet' },
    { account_number: '7412', account_name: 'Premier för individuella pensionsförsäkringar' },
    { account_number: '7533', account_name: 'Särskild löneskatt för pensionskostnader' },
    { account_number: '5420', account_name: 'Programvaror' },
    { account_number: '2890', account_name: 'Övriga kortfristiga skulder' },
  ]
  const ledger = (over: Record<string, unknown> = {}) =>
    createTableMockSupabase({
      chart_of_accounts: { data: chart, error: null },
      cash_accounts: { data: [{ id: 'cash-bank', ledger_account: '1930' }, { id: 'cash-card', ledger_account: '2890' }], error: null },
      ...over,
    })

  it('names the one account in the chart, off the bank side, with the facts that name it', async () => {
    const { supabase, findCalls } = ledger()
    const out = await memoryAccountsFor(
      supabase as unknown as SupabaseClient,
      COMPANY,
      [row('tx-1', 'Traktamente P')],
      [fact('f-1', 'Utlandstraktamente bokas 7323 D / 1930 K'), fact('f-2', 'Traktamente på resan: 7323')],
    )
    expect(out.get('tx-1')).toEqual({ account: '7323', account_name: 'Skattefria traktamenten, utlandet', fact_ids: ['f-1', 'f-2'] })
    expect(findCalls('chart_of_accounts', 'eq')).toEqual([['company_id', COMPANY], ['is_active', true]])
  })

  it('names none when the facts name two accounts, or disagree', async () => {
    const { supabase } = ledger()
    const out = await memoryAccountsFor(
      supabase as unknown as SupabaseClient,
      COMPANY,
      [row('tx-1', 'SHB LIV'), row('tx-2', 'Traktamente M')],
      [
        fact('f-1', 'SHB LIV: 7412 D premie, 7533 D löneskatt mot 2514 K, 1930 K'),
        fact('f-2', 'Traktamente bokas på 7323'),
        fact('f-3', 'Traktamente bokas på 5420'),
      ],
    )
    expect(out.size).toBe(0)
  })

  it('leaves out a number the chart does not hold, and the row\'s own ledger', async () => {
    const { supabase } = ledger()
    const out = await memoryAccountsFor(
      supabase as unknown as SupabaseClient,
      COMPANY,
      [row('tx-1', 'Adobe', { cash_account_id: 'cash-card' })],
      [fact('f-1', 'Adobe på företagskortet bokas 5420 D / 2890 K, kundnummer 4711')],
    )
    expect(out.get('tx-1')?.account).toBe('5420')
  })

  it("names none for a payment only the company's own OCR names", async () => {
    const named = async (orgNumber: string) => {
      const { supabase } = ledger({ company_settings: { data: { org_number: orgNumber, entity_type: 'aktiebolag' } } })
      const out = await memoryAccountsFor(
        supabase as unknown as SupabaseClient,
        COMPANY,
        [row('tx-1', 'Traktamente 1655446688087')],
        [fact('f-1', 'Traktamente bokas 7323 D / 1930 K')],
      )
      return out.has('tx-1')
    }
    expect(await named('554466-8808')).toBe(false)
    expect(await named('556012-3456')).toBe(true)
  })

  it('reads nothing when no fact speaks of a row', async () => {
    const { supabase, findCalls } = ledger()
    const out = await memoryAccountsFor(supabase as unknown as SupabaseClient, COMPANY, [row('tx-1', 'Telia')], [fact('f-1', 'Hyran bokas på 5010')])
    expect(out.size).toBe(0)
    expect(findCalls('chart_of_accounts', 'select')).toEqual([])
  })

  it('throws when the chart cannot be read: the caller then names none', async () => {
    const { supabase } = ledger({ chart_of_accounts: { data: null, error: { message: 'timeout' } } })
    await expect(
      memoryAccountsFor(supabase as unknown as SupabaseClient, COMPANY, [row('tx-1', 'Traktamente P')], [fact('f-1', 'Traktamente bokas 7323 D / 1930 K')]),
    ).rejects.toThrow('timeout')
  })
})

describe('memoryProposal', () => {
  const memory = { account: '7323', account_name: 'Skattefria traktamenten, utlandet', fact_ids: ['f-1'] }

  it('books through the one catalog template on the account, with its moms, and is always reviewed', () => {
    const p = memoryProposal({ amount: -10280.2 }, memory, 'aktiebolag')
    expect(p).toMatchObject({
      source: 'memory',
      template_id: 'personnel_per_diem_abroad_taxfree',
      booking: { kind: 'template', template_id: 'personnel_per_diem_abroad_taxfree' },
      debit_account: '7323',
      credit_account: '1930',
      requires_review: true,
      memory_fact_ids: ['f-1'],
    })
    expect(p.vat_unknown).toBeUndefined()
    expect(booksWithoutReview(p)).toBe(false)
    expect(agentBookingFor(p, 'aktiebolag')).toMatchObject({ account_override: '7323' })
    expect(whyTextSv(p)).toContain('sparade minne')
  })

  it('books an account no single template books with the underlag\'s moms, never as momsfri', () => {
    const fund = memoryProposal({ amount: -15000 }, { account: '1351', account_name: 'Andelar i noterade företag', fact_ids: ['f-2'] }, 'aktiebolag')
    expect(fund).toMatchObject({ source: 'memory', template_id: 'memory:1351', name_sv: 'Andelar i noterade företag', vat_unknown: true, requires_review: true })
    expect(fund.booking).toMatchObject({ kind: 'account', account: '1351' })
    // An agent states the moms itself.
    expect(agentBookingFor(fund, 'aktiebolag')).toBeNull()
    expect(whyTextSv(fund)).toContain('minnet säger inte vilken moms')

    const software = memoryProposal({ amount: -499 }, { account: '5420', account_name: 'Programvaror', fact_ids: ['f-3'] }, 'aktiebolag')
    expect(software.vat_unknown).toBe(true)
  })

  it('takes money in on the account\'s credit side', () => {
    const p = memoryProposal({ amount: 15000 }, { account: '1351', account_name: 'Andelar i noterade företag', fact_ids: ['f-2'] }, 'aktiebolag')
    expect([p.debit_account, p.credit_account]).toEqual(['1930', '1351'])
  })

  it('takes back the deductible half on a refund of a personbil leasing, none without VAT registration', () => {
    const leasing = { account: '5615', account_name: 'Leasing av personbilar', fact_ids: ['f-4'] }
    const refund = memoryProposal({ amount: 1250 }, leasing, 'aktiebolag', true)
    expect(refund).toMatchObject({ vat_unknown: true, requires_review: true, booking: { kind: 'account', account: '5615', vat_amount: 125 } })
    expect(categorizeBodyFor(refund)).toMatchObject({ account_override: '5615', vat_treatment: 'standard_25', vat_amount: 125 })
    expect(categorizeBodyFor(memoryProposal({ amount: 1250 }, leasing, 'aktiebolag', false))).not.toHaveProperty('vat_amount')
    expect(categorizeBodyFor(memoryProposal({ amount: 1250 }, leasing, 'aktiebolag'))).not.toHaveProperty('vat_amount')
    expect(categorizeBodyFor(memoryProposal({ amount: 15000 }, { account: '1351', account_name: 'Andelar', fact_ids: ['f-2'] }, 'aktiebolag', true))).not.toHaveProperty('vat_amount')
  })

  it('is logged and offered to the assistant as the saved memory', () => {
    const p = memoryProposal({ amount: -10280.2 }, memory, 'aktiebolag')
    expect(offeredSuggestions([p]).suggestions[0]).toMatchObject({ source: 'memory', source_id: 'personnel_per_diem_abroad_taxfree' })
    expect(candidateFromProposal(p)).toMatchObject({ account: '7323', source: 'memory' })
  })
})

describe('leadWithMemory', () => {
  const catalog = (id: string) => proposalFromTemplate(getTemplateById(id)!, 'catalog', 0.5)
  const memory = { account: '7323' }
  const lead = () => memoryProposal({ amount: -100 }, { ...memory, account_name: 'Skattefria traktamenten, utlandet', fact_ids: ['f-1'] })

  it('goes ahead of the assistant and the catalog, and takes the catalog\'s copy of its template off', () => {
    const assistant = accountProposal({ id: 'assistant:tx-1', source: 'assistant', account: '7321', label: 'Traktamente', category: 'expense_travel', vat_treatment: 'exempt', amount: -100, confidence: 0.6 })
    const out = leadWithMemory(
      [assistant, catalog('personnel_per_diem_sweden_taxfree'), catalog('personnel_per_diem_abroad_taxfree')],
      memory,
      lead,
    )
    expect(out.map((p) => [p.source, p.template_id])).toEqual([
      ['memory', 'personnel_per_diem_abroad_taxfree'],
      ['assistant', 'assistant:tx-1'],
      ['catalog', 'personnel_per_diem_sweden_taxfree'],
    ])
  })

  it('adds nothing when the company\'s own proposal already books the account', () => {
    const own = { ...catalog('personnel_per_diem_abroad_taxfree'), source: 'rule' as const }
    const list = [own, catalog('personnel_per_diem_sweden_taxfree')]
    expect(leadWithMemory(list, memory, lead)).toBe(list)
  })

  it('goes after the company\'s own proposal of another account', () => {
    const own = { ...catalog('personnel_per_diem_sweden_taxfree'), source: 'rule' as const }
    expect(leadWithMemory([own], memory, lead).map((p) => p.source)).toEqual(['rule', 'memory'])
  })
})
