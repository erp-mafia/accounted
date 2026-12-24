/**
 * A hook run as React runs it in the page, in the node test environment:
 * state, effects, re-renders and the unmount, without a DOM. The component
 * that calls it renders nothing, so React only needs a root to stand on.
 *
 *   const dialog = await renderHook((open: boolean) => useDialogFailure(open), true)
 *   await dialog.act(() => dialog.current[1]('Kunde inte spara'))
 *   await dialog.render(false) // the same component, rendered again
 *   await dialog.unmount()
 *
 * Call vi.unstubAllGlobals() after each test: it stands in for window and document.
 */
import { act, createElement, useEffect } from 'react'
import { createRoot } from 'react-dom/client'
import { vi } from 'vitest'

export async function renderHook<Props, Result>(useIt: (props: Props) => Result, props: NoInfer<Props>) {
  const nothing = () => {}
  const page = { nodeType: 9, addEventListener: nothing, removeEventListener: nothing, activeElement: null, querySelectorAll: () => [] }
  const container = {
    nodeType: 1,
    nodeName: 'DIV',
    tagName: 'DIV',
    namespaceURI: 'http://www.w3.org/1999/xhtml',
    ownerDocument: page,
    addEventListener: nothing,
    removeEventListener: nothing,
    textContent: '',
    firstChild: null,
  }
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('window', { event: undefined, document: page, HTMLIFrameElement: class {}, addEventListener: nothing, removeEventListener: nothing, location: { hash: '' } })
  vi.stubGlobal('document', page)

  const seen = { current: undefined as Result }
  function Probe({ value }: { value: Props }) {
    const result = useIt(value)
    useEffect(() => {
      seen.current = result
    })
    return null
  }
  const root = createRoot(container as unknown as Element)
  const render = (value: Props) => act(async () => root.render(createElement(Probe as (p: { value: Props }) => null, { value })))
  await render(props)
  return {
    /** What the hook answered in its last render. */
    get current() {
      return seen.current as Result
    },
    render,
    act: (work: () => void | Promise<void>) => act(async () => work()),
    unmount: () => act(async () => root.unmount()),
  }
}
