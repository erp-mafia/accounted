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
