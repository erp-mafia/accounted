/**
 * The button that evens out the last öre of an opening balance puts them on
 * the account the company's own legal form closes its year to, as an SIE import
 * does: 2099 is an aktiebolag's, and an enskild firma has no such account.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { control, drawn, textOf, type Page } from '@/tests/drawn'
import { renderHook } from '@/tests/render-hook'

const active = vi.hoisted(() => ({ company: null as { id: string; entity_type: string } | null }))

vi.mock('next-intl', () => {
  // The key and its values stand for the text.
  const t = (key: string, values?: object) => (values ? `${key} ${JSON.stringify(values)}` : key)
  return { useTranslations: () => t }
})
vi.mock('@/contexts/CompanyContext', () => ({ useCompanyOptional: () => active }))

import OpeningBalanceRowEditor, { type EditableRow, type OpeningBalanceEditorState } from '../OpeningBalanceRowEditor'

let page: Page | null = null
beforeEach(() => {
  active.company = { id: 'company-1', entity_type: 'aktiebolag' }
})
afterEach(async () => {
  await page?.unmount()
  page = null
  vi.unstubAllGlobals()
})

const row = (account_number: string, debit_amount: number, credit_amount: number): EditableRow =>
  ({ id: `row-${account_number}`, account_number, account_name: '', debit_amount, credit_amount, validation_errors: [], bas_match: null })

async function grid(...initialRows: EditableRow[]) {
  const told = vi.fn<(state: OpeningBalanceEditorState) => void>()
  page = await renderHook(() => OpeningBalanceRowEditor({ initialRows, onChange: told }), undefined)
  const roundLabel = () => drawn(page!.current).map((el) => (el.props.onClick ? textOf(el.props.children) : '')).find((text) => text.startsWith('ob_editor_round'))
  return {
    roundLabel,
    round: () => page!.act(() => control(page!, roundLabel()!).props.onClick()),
    state: () => told.mock.lastCall![0],
    amounts: () => told.mock.lastCall![0].rows.map((r) => [r.account_number, r.debit_amount, r.credit_amount]),
  }
}

it.each([
  ['enskild_firma', '2010', 'Eget kapital'],
  ['ideell_forening', '2069', 'Årets resultat'],
  ['aktiebolag', '2099', 'Årets resultat'],
  ['ekonomisk_forening', '2099', 'Årets resultat'],
  ['bostadsrattsforening', '2099', 'Årets resultat'],
])('%s: the öre go to %s, and the button says so', async (entity_type, account, name) => {
  active.company = { id: 'company-1', entity_type }
  const { roundLabel, round, state, amounts } = await grid(row('1930', 1000.4, 0), row('2350', 0, 1000))
  expect(roundLabel()).toContain(`"account":"${account}"`)
  await round()
  expect(amounts()).toEqual([['1930', 1000.4, 0], ['2350', 0, 1000], [account, 0, 0.4]])
  expect(state().rows[2].account_name).toBe(name)
  expect(state().canSubmit).toBe(true)
})

// A sole trader's 2010 nearly always has a row of its own, and the SIE import
// too books the difference beside it. The correction of a booked opening
// balance merges the rows of an account, and the books refuse a row with both
// a debit and a credit.
it.each([
  ['the smaller side is taken from the larger', [row('2010', 0, 1000), row('2010', 0.4, 0)], [['2010', 0, 999.6]]],
  ['the later row may be the larger', [row('2010', 0.4, 0), row('2010', 0, 1000)], [['2010', 0, 999.6]]],
  ['rows on the same side add up', [row('2010', 0, 1000), row('2010', 0, 0.4)], [['2010', 0, 1000.4]]],
  ['rows that cancel out leave none', [row('2010', 0, 999.6), row('2099', 0, 0.4), row('2099', 0.4, 0)], [['2010', 0, 999.6]]],
])('a correction opens on one-sided rows: %s', async (_name, equity, merged) => {
  const bank = merged[0][2] as number
  const { amounts, state } = await grid(row('1930', bank, 0), ...equity)
  expect(amounts()).toEqual([['1930', bank, 0], ...merged])
  expect(state().canSubmit).toBe(true)
})

it('offers no rounding without a company whose legal form is known', async () => {
  active.company = null
  const { roundLabel } = await grid(row('1930', 1000.4, 0), row('2350', 0, 1000))
  expect(roundLabel()).toBeUndefined()
})
