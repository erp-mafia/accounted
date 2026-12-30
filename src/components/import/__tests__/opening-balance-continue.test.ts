import { afterEach, expect, it, vi } from 'vitest'
import type { ComponentProps } from 'react'
import { control, drawn } from '@/tests/drawn'
import { renderHook } from '@/tests/render-hook'

vi.mock('next-intl', () => {
  const t = (key: string) => key
  return { useTranslations: () => t }
})

import OpeningBalanceEditStep from '../OpeningBalanceEditStep'
import OpeningBalanceRowEditor from '../OpeningBalanceRowEditor'

afterEach(() => {
  vi.unstubAllGlobals()
})

type Rows = ComponentProps<typeof OpeningBalanceEditStep>['rows']

/** Whether Fortsätt is held back once the grid has told the step about its rows. */
async function continueIsHeld(rows: Rows): Promise<boolean> {
  const step = await renderHook(
    () => OpeningBalanceEditStep({ rows, withoutFile: true, onContinue: () => {}, onBack: () => {} }),
    undefined,
  )
  const grid = drawn(step.current).find((el) => el.type === OpeningBalanceRowEditor)!
  const told = vi.fn()
  await renderHook(
    () => OpeningBalanceRowEditor({ ...(grid.props as ComponentProps<typeof OpeningBalanceRowEditor>), onChange: told }),
    undefined,
  )
  expect(told).toHaveBeenCalled()
  await step.act(() => grid.props.onChange(told.mock.lastCall![0]))
  return control(step, 'ob_edit_continue').props.disabled
}

const row = { account_name: '', validation_errors: [], bas_match: null }

it('opening balances by hand: the blank row cannot be gone on from, two balanced rows can', async () => {
  expect(await continueIsHeld([])).toBe(true)
  expect(
    await continueIsHeld([
      { ...row, account_number: '1930', debit_amount: 1000, credit_amount: 0 },
      { ...row, account_number: '2081', debit_amount: 0, credit_amount: 1000 },
    ]),
  ).toBe(false)
})

it.each([
  ['by hand, class 9', true, '9030', true],
  ['by hand, class 0', true, '0100', true],
  ['by hand, class 2', true, '2081', false],
  ['from a file, class 9', false, '9030', false],
])('the grid marks an account typed over 2091: %s', async (_name, withoutFile, typed, marked) => {
  const step = await renderHook(
    () =>
      OpeningBalanceEditStep({
        rows: [
          { ...row, account_number: '1930', debit_amount: 1000, credit_amount: 0 },
          { ...row, account_number: '2091', debit_amount: 0, credit_amount: 1000 },
        ],
        withoutFile,
        onContinue: () => {},
        onBack: () => {},
      }),
    undefined,
  )
  const props = drawn(step.current).find((el) => el.type === OpeningBalanceRowEditor)!.props as ComponentProps<typeof OpeningBalanceRowEditor>
  const told = vi.fn()
  const grid = await renderHook(() => OpeningBalanceRowEditor({ ...props, onChange: told }), undefined)
  const accountField = drawn(grid.current).filter((el) => el.props.suggestions)[1]
  await grid.act(() => accountField.props.onChange(typed))

  const state = told.mock.lastCall![0]
  expect(state.rows[1].account_number).toBe(typed)
  expect(state.rows[1].validation_errors.length > 0).toBe(marked)
  expect(state.canSubmit).toBe(!marked)
})
