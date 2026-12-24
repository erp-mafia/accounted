import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { MouseEvent } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { dropPressWhileClosing } from '../closing-press'

describe('dropPressWhileClosing', () => {
  const press = (state: string) => {
    const event = { currentTarget: { dataset: { state } }, preventDefault: vi.fn(), stopPropagation: vi.fn() }
    dropPressWhileClosing(event as unknown as MouseEvent<HTMLElement>)
    return event
  }

  it('drops a press on a panel that is on its way out', () => {
    const event = press('closed')
    expect(event.stopPropagation).toHaveBeenCalledOnce()
    // An Enter in a field presses the form's submit button: it must not submit either.
    expect(event.preventDefault).toHaveBeenCalledOnce()
  })

  it('lets every press through while the panel is open', () => {
    const event = press('open')
    expect(event.stopPropagation).not.toHaveBeenCalled()
    expect(event.preventDefault).not.toHaveBeenCalled()
  })

  it.each(['dialog.tsx', 'slide-over.tsx'])('guards the panel in %s, after the props a caller hands on', (name) => {
    const source = readFileSync(join(__dirname, '..', name), 'utf8')
    expect(source).toMatch(/\{\.\.\.props\}\n\s+onClickCapture=\{dropPressWhileClosing\}\n\s+>/)
  })
})
