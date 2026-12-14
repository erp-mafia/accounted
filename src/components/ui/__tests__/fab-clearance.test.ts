/**
 * The floating assistant button and the page share the bottom right corner
 * (crm#1841). The wiring is CSS, plus the one height the bulk bar publishes,
 * so a render test would not see it: these checks keep the ends connected.
 * The button used to wait for an attribute on <body> that nothing set, so it
 * never lifted.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  AGENT_FAB_CLEARANCE_CLASS,
  AGENT_FAB_PROPS,
  FAB_ABOVE_BOTTOM_BAR_CLASS,
  PAGE_BOTTOM_BAR_HEIGHT_VAR,
  PAGE_BOTTOM_BAR_PROPS,
  publishPageBottomBarHeight,
} from '../fab-clearance'

const read = (path: string) => readFileSync(join(process.cwd(), path), 'utf8')
const trigger = read('src/components/agent/AgentTrigger.tsx')

describe('assistant button clearance', () => {
  it('the button marks itself, and the clearance reads that marker', () => {
    expect(trigger).toContain('{...AGENT_FAB_PROPS}')
    for (const attr of Object.keys(AGENT_FAB_PROPS)) {
      expect(AGENT_FAB_CLEARANCE_CLASS).toContain(`body:has([${attr}])`)
    }
  })

  it('the button lifts on the marker a bottom bar renders, not on a body attribute', () => {
    for (const attr of Object.keys(PAGE_BOTTOM_BAR_PROPS)) {
      expect(FAB_ABOVE_BOTTOM_BAR_CLASS).toContain(`md:[body:has([${attr}])_&]:bottom-[max(5rem,`)
      expect(trigger).toContain('${FAB_ABOVE_BOTTOM_BAR_CLASS}')
      expect(trigger).not.toContain(`body[${attr}]`)
      expect(AGENT_FAB_CLEARANCE_CLASS).toContain(`:has([${attr}])`)
    }
    expect(read('src/components/support/SupportAskTrigger.tsx')).toContain('${FAB_ABOVE_BOTTOM_BAR_CLASS}')
  })

  it('on a phone the collapsed handle lifts above a bottom bar too, measured from the bottom nav', () => {
    for (const attr of Object.keys(PAGE_BOTTOM_BAR_PROPS)) {
      expect(trigger).toContain(
        `max-md:[body:has([${attr}])_&]:bottom-[calc(var(--bottom-nav-h)+max(5.5rem,calc(var(${PAGE_BOTTOM_BAR_HEIGHT_VAR},0px)+2rem)))]`,
      )
    }
  })

  it('a bulk bar that wraps publishes its height, and the lift and the clearance clear all of it', () => {
    expect(read('src/components/ui/bulk-selection-bar.tsx')).toContain('publishPageBottomBarHeight(bar)')
    // One row (at most 3rem) leaves the lift at 5rem and the clearance at 9rem.
    expect(FAB_ABOVE_BOTTOM_BAR_CLASS).toContain(`max(5rem,calc(var(${PAGE_BOTTOM_BAR_HEIGHT_VAR},0px)+2rem))`)
    expect(AGENT_FAB_CLEARANCE_CLASS).toContain(`pb-[max(9rem,calc(var(${PAGE_BOTTOM_BAR_HEIGHT_VAR},0px)+6rem))]`)
  })

  it('the page and the transaction panel reserve the corner', () => {
    expect(read('src/components/dashboard/MainContainer.tsx')).toContain('AGENT_FAB_CLEARANCE_CLASS)')
    expect(read('src/components/transactions/TransactionDrawer.tsx')).toContain('AGENT_FAB_CLEARANCE_CLASS)')
  })

  it('every bottom bar with an action at its right end declares itself', () => {
    for (const path of [
      'src/components/ui/floating-bulk-bar.tsx',
      'src/app/(dashboard)/transactions/page.tsx',
      'src/components/reconciliation/ManualMatchMode.tsx',
    ]) {
      expect(read(path), path).toContain('{...PAGE_BOTTOM_BAR_PROPS}')
    }
  })
})

describe('publishPageBottomBarHeight', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('keeps the bar height on <html> while the bar is shown, and takes it away after', () => {
    const style = new Map<string, string>()
    let onResize = () => {}
    vi.stubGlobal('document', {
      documentElement: {
        style: {
          setProperty: (name: string, value: string) => style.set(name, value),
          removeProperty: (name: string) => style.delete(name),
        },
      },
    })
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(callback: () => void) {
          onResize = callback
        }
        observe() {}
        disconnect() {}
      },
    )
    const bar = { offsetHeight: 44 }

    const unpublish = publishPageBottomBarHeight(bar as unknown as HTMLElement)
    expect(style.get(PAGE_BOTTOM_BAR_HEIGHT_VAR)).toBe('44px')

    bar.offsetHeight = 108
    onResize()
    expect(style.get(PAGE_BOTTOM_BAR_HEIGHT_VAR)).toBe('108px')

    unpublish()
    expect(style.has(PAGE_BOTTOM_BAR_HEIGHT_VAR)).toBe(false)
  })
})
