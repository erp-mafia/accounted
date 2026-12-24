/**
 * What a component drew, read and pressed without a DOM: `renderHook` runs the
 * component as a hook (tests/render-hook.ts) and these walk the elements it
 * returned, slots included. What those elements draw in turn is not run.
 *
 * The tests that use it mock next-intl so that a key stands for its text, and
 * press and read by the key.
 */
import { isValidElement, type ReactElement } from 'react'
import { DialogFailure } from '@/components/ui/dialog'
import { RowFailure } from '@/components/ui/row-failure'

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the props of whatever the component drew
export type Drawn = ReactElement<Record<string, any>>
export type Page = { current: unknown; act: (work: () => void | Promise<void>) => Promise<void>; unmount: () => Promise<void> }

export function drawn(node: unknown): Drawn[] {
  if (Array.isArray(node)) return node.flatMap(drawn)
  if (!isValidElement(node)) return []
  return [node as Drawn, ...Object.values((node as Drawn).props).flatMap(drawn)]
}

export const textOf = (node: unknown): string =>
  Array.isArray(node) ? node.map(textOf).join('') : isValidElement(node) ? textOf((node as Drawn).props.children) : typeof node === 'string' ? node.trim() : ''

/** The red lines on the page. */
export const redLines = (page: Page) =>
  drawn(page.current)
    .filter((el) => (el.type === RowFailure || el.type === DialogFailure) && el.props.children)
    .map((el) => el.props.children)

/** The n:th element that takes `prop` and is named `name`: by its text, its id or its label. */
export function control(page: Page, name: string, n = 0, prop = 'onClick'): Drawn {
  const named = ({ props }: Drawn) => [textOf(props.children), props.id, props.placeholder, props.ariaLabel, props['aria-label']].includes(name)
  const found = drawn(page.current).filter((el) => el.props[prop] && named(el))[n]
  if (!found) throw new Error(`nothing on the page is named ${name}`)
  return found
}

/** Presses it; the answer to a request it makes may come later. */
export const press = (page: Page, name: string, n = 0) => page.act(() => void control(page, name, n).props.onClick())
export const type = (page: Page, name: string, value: string) => page.act(() => control(page, name, 0, 'onChange').props.onChange({ target: { value } }))

export const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status })

/** An answer the test gives when it wants to: the person has moved on by then. */
export function held() {
  let give!: (response: Response) => void
  const answer = new Promise<Response>((resolve) => (give = resolve))
  return { answer, give }
}
