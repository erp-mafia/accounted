import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

/**
 * Tailwind's has-variants through a group or a peer compile to `:is(... *)`:
 * the rule names no class on the element it styles. When the state inside
 * `:has()` may have changed, the browser then has nothing to narrow the search
 * by and restyles every element under the nearest ancestor a `:has()` rule
 * looks at, which here is `body` (components/ui/fab-clearance.ts). One such
 * rule in the sidebar made every keystroke, in any field, restyle the whole
 * page: next to a list of a year's verifikat, typing froze.
 *
 * Write the ancestor out in an arbitrary variant, which ends in the class
 * itself: `[li:has(:focus-visible)_&]:opacity-100`.
 *
 * Tailwind reads class names out of every tracked text file, tests and docs
 * included, so a mention anywhere puts the rule in the stylesheet. Every
 * tracked file is read here for that reason, and this one spells the variants
 * in two parts.
 */
const VARIANT = ['has', '-'].join('')
const SCOPELESS_HAS = new RegExp(`\\b(?:group|peer)-(?:not-)?${VARIANT}[[(a-z][^\\s'"\`]*`, 'g')

describe('Tailwind has-variants', () => {
  it('recognises the forms that restyle the whole page', () => {
    expect(`group-${VARIANT}[:focus-visible]/fav:pr-8`.match(SCOPELESS_HAS)).not.toBeNull()
    expect(`peer-${VARIANT}checked:opacity-100`.match(SCOPELESS_HAS)).not.toBeNull()
    expect(`[li:has(:focus-visible)_&]:pr-8 ${VARIANT}[[data-nav-pending]]:opacity-50`.match(SCOPELESS_HAS)).toBeNull()
  })

  it('are never used, or named, through a group or a peer', () => {
    const files = execFileSync('git', ['ls-files', '-z', '--', '*.ts', '*.tsx', '*.js', '*.mjs', '*.css', '*.md', '*.mdx', '*.html', '*.json'], {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    })
      .split('\0')
      .filter(Boolean)
    const uses = files.flatMap((file) => {
      let text: string
      try {
        text = readFileSync(file, 'utf8')
      } catch {
        return [] // Deleted in the working tree and still in the index.
      }
      return (text.match(SCOPELESS_HAS) ?? []).map((use) => `${file}: ${use}`)
    })
    expect(uses).toEqual([])
  })
})
