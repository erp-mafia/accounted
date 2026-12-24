import { afterEach, expect, it, vi } from 'vitest'
import { control, drawn, held, json, redLines } from '@/tests/drawn'
import { renderHook } from '@/tests/render-hook'

vi.mock('next-intl', () => {
  const t = (key: string) => key
  return { useTranslations: () => t, useLocale: () => 'sv' }
})

import { SignatoryLinkDialog } from '../SignatoryLinkDialog'

afterEach(() => vi.unstubAllGlobals())

// Left while the mail was on its way, a mail that was never sent was said nowhere.
it('waits for the answer to the link it sends', async () => {
  const { answer, give } = held()
  vi.stubGlobal('fetch', () => answer)
  const flow = { session: { key: 1, options: {} }, open: () => {}, close: () => {} }
  const dialog = SignatoryLinkDialog({ flow }) as unknown as { type: (props: never) => unknown; props: never }
  const page = await renderHook(dialog.type, dialog.props)
  const cancel = () => control(page, 'cancel').props.disabled
  expect(cancel()).toBe(false)
  await page.act(() => drawn(page.current).find((el) => el.type === 'form')!.props.onSubmit({ preventDefault: () => {} }))
  expect(cancel()).toBe(true)
  await page.act(() => give(json(500, {})))
  expect(cancel()).toBe(false)
  expect(redLines(page)).toEqual(['create_failed'])
  await page.unmount()
})
