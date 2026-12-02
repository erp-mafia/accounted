/**
 * The shared entrances (`.stagger-enter` children and `.animate-rise`) let go
 * of the animation when it ends, and table rows in a staggered list
 * (`<tbody className="stagger-enter">`) enter with opacity alone
 * (globals.css). A `both` fill keeps the finished filter and transform applied
 * for good: Safari on an iPad left a table row, and later a section on Hem,
 * faded and blurred mid-entrance after the ones around it had settled.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const globals = readFileSync(join(__dirname, '../globals.css'), 'utf8')

/** The body of the first top-level block whose selector line is exactly `selector`. */
function block(selector: string): string {
  const start = globals.indexOf(`\n${selector} {`)
  expect(start, `${selector} is missing from globals.css`).toBeGreaterThan(-1)
  const open = globals.indexOf('{', start)
  let depth = 0
  for (let i = open; i < globals.length; i++) {
    if (globals[i] === '{') depth++
    else if (globals[i] === '}' && --depth === 0) return globals.slice(open + 1, i)
  }
  throw new Error(`${selector} is not closed`)
}

describe('stagger-enter table rows', () => {
  const rowRule = block('.stagger-enter > tr:not([data-no-stagger])')

  it('animate a keyframe that touches opacity and nothing else', () => {
    const name = rowRule.match(/animation-name:\s*([\w-]+);/)?.[1]
    expect(name).toBeDefined()
    const keyframes = block(`@keyframes ${name}`)
    const properties = [...keyframes.matchAll(/([a-z-]+)\s*:/g)].map((m) => m[1])
    expect(new Set(properties)).toEqual(new Set(['opacity']))
  })

  it('set longhands only, so the nth-child delays and the duration still apply', () => {
    // The row selector outranks `.stagger-enter > *:nth-child(n)`, so an
    // `animation:` shorthand here would reset every row's delay to 0.
    expect(rowRule).not.toMatch(/animation\s*:/)
    expect(rowRule).not.toMatch(/animation-delay/)
  })
})

describe('shared entrance animations', () => {
  it.each(['.stagger-enter > *:not([data-no-stagger])', '.animate-rise'])(
    '%s holds the from-state through the delay but not after the end',
    (selector) => {
      const shorthand = block(selector).match(/animation:\s*([^;]+);/)?.[1]
      expect(shorthand).toBeDefined()
      const words = shorthand!.split(/\s+/)
      expect(words).toContain('backwards')
      expect(words).not.toContain('both')
      expect(words).not.toContain('forwards')
    },
  )
})
