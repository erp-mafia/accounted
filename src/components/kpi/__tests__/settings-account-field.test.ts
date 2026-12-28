import { afterEach, expect, it, vi } from 'vitest'
import { control, drawn, redLines, type Page } from '@/tests/drawn'
import { renderHook } from '@/tests/render-hook'
import { getDefaultPreferences, KPI_DEFINITIONS } from '@/lib/reports/kpi-definitions'

vi.mock('next-intl', () => ({ useTranslations: () => (key: string) => key, useLocale: () => 'sv' }))
vi.mock('@/components/ui/viewer-lock', () => ({ useViewerLock: () => ({ canWrite: true, lockedTitle: undefined }) }))

import { KPISettingsDialog } from '../KPISettingsDialog'

afterEach(() => vi.unstubAllGlobals())

it('keeps an account number as it is typed, and saves the whole ones', async () => {
  const kpi = KPI_DEFINITIONS.find((def) => def.customizableAccounts)!
  const onSave = vi.fn(async () => null)
  const page: Page = await renderHook(
    () => KPISettingsDialog({ preferences: getDefaultPreferences(), onSave, saving: false }),
    undefined,
  )
  await page.act(() => {
    const row = drawn(page.current).filter((el) => el.type === 'button' && drawn(el.props.children).some((child) => [child.props.children].flat().includes(`def_${kpi.id}_label`)))[0]
    row.props.onClick()
  })
  const field = () => drawn(page.current).find((el) => el.type === 'input')!
  for (const typed of ['1', '19', '193', '1930', '1930, 19']) {
    await page.act(() => field().props.onChange({ target: { value: typed } }))
    expect(field().props.value).toBe(typed)
  }
  // The unfinished one is said, not dropped.
  await page.act(() => control(page, 'save').props.onClick())
  expect(onSave).not.toHaveBeenCalled()
  expect(redLines(page)).toEqual(['settings_account_incomplete'])

  await page.act(() => field().props.onChange({ target: { value: '1930' } }))
  await page.act(() => control(page, 'save').props.onClick())
  expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ accountOverrides: { [kpi.id]: ['1930'] } }))
  await page.unmount()
})
