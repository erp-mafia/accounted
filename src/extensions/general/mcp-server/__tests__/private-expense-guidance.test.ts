import { describe, it, expect } from 'vitest'
import { tools } from '../server'
import { bookkeepSkill } from '@/lib/agent-skills/workflows/bookkeep'
import { ALL_SCOPES } from '@/lib/auth/api-keys'
import { expenseClaimReverseChargeLines } from '@/lib/expenses/expense-claim-vat'

/**
 * A business cost somebody paid privately (utlägg) is registered with
 * gnubok_create_expense_claim: it books the verifikat and puts the person in
 * the register of who is owed (Utlägg). Booked with gnubok_create_voucher the
 * debt is on the right account, but nobody is in the register to pay back.
 *
 * The expense tool came after the guidance that named the voucher tool for a
 * private purchase, and is not in tools/list, so an assistant finds it only
 * where the listed tools and the bookkeeping workflow name it.
 */
const VOUCHER = 'gnubok_create_voucher'
const CLAIM = 'gnubok_create_expense_claim'

const descriptionOf = (name: string) => tools.find((t) => t.name === name)!.description
const speaksOfPrivateExpense = (text: string) => /utlägg|paid privately/i.test(text)

describe('guidance for a purchase somebody paid privately', () => {
  it.each(['gnubok_create_transactions', 'gnubok_categorize_transaction', VOUCHER])(
    '%s sends it to the expense claim tool',
    (name) => {
      expect(descriptionOf(name)).toContain(CLAIM)
    },
  )

  it('no tool description that speaks of utlägg names the voucher tool without the claim tool', () => {
    const misleading = tools.filter(
      (t) => speaksOfPrivateExpense(t.description) && t.description.includes(VOUCHER) && !t.description.includes(CLAIM),
    )
    expect(misleading.map((t) => t.name)).toEqual([])
  })

  it('no paragraph of the bookkeeping workflow does either', () => {
    const misleading = bookkeepSkill.body
      .split('\n')
      .filter((line) => speaksOfPrivateExpense(line) && line.includes(VOUCHER) && !line.includes(CLAIM))
    expect(misleading).toEqual([])
    expect(bookkeepSkill.body).toContain(CLAIM)
  })

  it('says where a privately paid asset goes: expense_account takes no 12xx, lines do', () => {
    expect(bookkeepSkill.body).toMatch(/12xx\) goes in the tool's `lines`/)
    expect(descriptionOf(CLAIM)).toMatch(/Assets \(12xx\) go in lines/)
  })

  it('names the basis accounts that carry a 12 or 6 % reverse charge on a claim, in the box of the seller', () => {
    const rule = bookkeepSkill.body.split('\n').find((line) => line.includes('`reverse_charge`') && line.includes(CLAIM))!
    const basis = [
      ['eu_services', '4536', 0.12],
      ['eu_services', '4537', 0.06],
      ['non_eu_services', '4532', 0.12],
      ['non_eu_services', '4533', 0.06],
    ] as const
    expect(rule).toContain('4536 or 4537 (EU), 4532 or 4533 (outside the EU)')
    for (const [kind, account, rate] of basis) {
      const lines = expenseClaimReverseChargeLines(1000, kind, account, null)
      expect(lines?.map((l) => l.debit_amount + l.credit_amount)).toEqual([1000 * rate, 1000 * rate])
    }
  })

  it('asks for the deductible moms, as the claim tool has no head count for a representation meal', () => {
    expect(bookkeepSkill.body).toContain('`vat_amount` is the Swedish moms the company may deduct')
    const representation = bookkeepSkill.body.split('\n').find((line) => line.includes('`representation_participants`') && line.includes(CLAIM))
    expect(representation).toContain('compute the deductible moms from the VAT atom')
    const claimArgs = (tools.find((t) => t.name === CLAIM)!.inputSchema as { properties: Record<string, unknown> }).properties
    expect(claimArgs).not.toHaveProperty('representation_participants')
    expect(claimArgs).not.toHaveProperty('notes')
  })

  it('sends the transfer that pays the person back to the match tool, so the claim is closed', () => {
    const row = bookkeepSkill.body.split('\n').find((line) => line.startsWith('|') && line.includes('gnubok_match_expense_payout'))
    expect(row).toMatch(/pays one person back for utlägg/)
    expect(tools.some((t) => t.name === 'gnubok_match_expense_payout')).toBe(true)
    expect(tools.some((t) => t.name === 'gnubok_list_expense_claims')).toBe(true)
  })

  it('a search for a private purchase answers the claim tool first', async () => {
    const search = tools.find((t) => t.name === 'gnubok_search_tools')!
    const result = (await search.execute(
      { query: 'privat utlägg', detail: 'name', __keyScopes: ALL_SCOPES },
      'company-id',
      'user-id',
      {} as never,
      { type: 'api_key' },
    )) as { tools: Array<{ name: string }> }
    expect(result.tools[0]?.name).toBe(CLAIM)
  })
})
