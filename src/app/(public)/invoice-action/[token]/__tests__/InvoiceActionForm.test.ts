/** The answer page's form: the day a customer pays by is sent only once a day within the window is chosen. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { drawn, json, type Page } from '@/tests/drawn'
import { renderHook } from '@/tests/render-hook'
import type { InvoiceActionTexts } from '../answer-texts'
import { AnsweredCard, InvoiceActionForm } from '../InvoiceActionForm'

const texts = new Proxy({ errors: { LINK_INVALID: 'link', NOTE_TOO_LONG: 'note', DATE_INVALID: 'day', default: 'other' } } as Record<string, unknown>, {
  get: (known, key) => known[key as string] ?? key,
}) as unknown as InvoiceActionTexts

let sent: unknown[]
let answer: () => Response
beforeEach(() => {
  sent = []
  answer = () => json(200, { success: true })
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    sent.push(JSON.parse(String(init.body)))
    return answer()
  })
})
afterEach(() => vi.unstubAllGlobals())

const open = () =>
  renderHook(
    () => InvoiceActionForm({ token: 'tok', texts, promise: { min: '2027-01-02', max: '2027-02-01' }, children: null }),
    undefined,
  )
const propsOf = (page: Page, component: unknown) => drawn(page.current).find((el) => el.type === component)?.props
const option = (page: Page, n: number) => page.act(() => drawn(page.current).filter((el) => el.props.role === 'radio')[n]!.props.onClick())
const sendButton = (page: Page) => drawn(page.current).find((el) => 'loading' in el.props)!.props
const day = (page: Page, value: string) => page.act(() => propsOf(page, Input)!.onChange({ target: { value } }))
const settle = (page: Page) => page.act(() => new Promise((resolve) => setTimeout(resolve, 0)))

describe('InvoiceActionForm', () => {
  it('asks for the day instead of a note, and opens the button only for a day within the window', async () => {
    const page = await open()
    await option(page, 1)
    expect(propsOf(page, Textarea)).toBeUndefined()
    expect(propsOf(page, Input)).toMatchObject({ type: 'date', min: '2027-01-02', max: '2027-02-01' })
    for (const [value, closed] of [['', true], ['2027-01-01', true], ['2027-02-02', true], ['2027-01-02', false], ['2027-02-01', false]] as const) {
      await day(page, value)
      expect(sendButton(page).disabled, value).toBe(closed)
    }
    await page.act(() => void sendButton(page).onClick())
    await settle(page)
    expect(sent).toEqual([{ token: 'tok', action: 'will_pay', promised_on: '2027-02-01' }])
    expect(drawn(page.current).find((el) => el.type === AnsweredCard)?.props).toMatchObject({ response: 'will_pay', promisedOn: '2027-02-01' })
    await page.unmount()
  })

  it('sends no day with another answer, even one chosen first', async () => {
    const page = await open()
    await option(page, 1)
    await day(page, '2027-01-10')
    await option(page, 2)
    await page.act(() => void sendButton(page).onClick())
    await settle(page)
    expect(sent).toEqual([{ token: 'tok', action: 'disputed', note: null }])
    expect(drawn(page.current).find((el) => el.type === AnsweredCard)?.props).toMatchObject({ response: 'disputed' })
    await page.unmount()
  })
})
