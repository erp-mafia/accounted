import { expect, it, vi } from 'vitest'
import type { ComponentProps } from 'react'
import { control, drawn } from '@/tests/drawn'
import { renderHook } from '@/tests/render-hook'

vi.mock('next-intl', () => {
  const t = Object.assign((key: string) => key, { rich: (key: string) => key })
  return { useTranslations: () => t }
})

import RegisterEditStep from '../RegisterEditStep'
import { useRegisterImportConfig } from '../register-import-config'
import { parseCustomersFile } from '@/lib/import/customers/parser'

it('a customer row the file made Swedish can be imported once its type is picked in the review', async () => {
  const file = new TextEncoder().encode('Namn;Privatperson;Land\nFar East Pte. Ltd;False;SG').buffer as ArrayBuffer
  const parsed = await parseCustomersFile(file, 'kunder.csv')
  const config = await renderHook(() => useRegisterImportConfig('customers'), undefined)
  const onExecute = vi.fn()
  const props = {
    config: config.current,
    rows: parsed.rows.map((r) => ({ ...r, duplicate_match: null })),
    onExecute,
    onBack: () => {},
    isLoading: false,
    error: null,
    headers: parsed.headers,
    previewRows: parsed.preview_rows,
    detectedColumns: parsed.detected_columns,
  } as unknown as ComponentProps<typeof RegisterEditStep>
  const step = await renderHook(() => RegisterEditStep(props), undefined)
  const pick = (type: string) =>
    step.act(() => drawn(step.current).find((el) => el.props.onValueChange)!.props.onValueChange(type))

  expect(control(step, 'import_rows').props.disabled).toBe(true)
  await pick('eu_business')
  expect(control(step, 'import_rows').props.disabled).toBe(true)
  await pick('non_eu_business')
  expect(control(step, 'import_rows').props.disabled).toBe(false)

  await step.act(() => control(step, 'import_rows').props.onClick())
  expect(onExecute.mock.lastCall![0]).toMatchObject([{ customer_type: 'non_eu_business', customer_type_stated: 'type', country: 'SG' }])
})
