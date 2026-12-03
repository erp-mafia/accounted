/**
 * iOS Safari's HTML parser turns digits it reads as a phone number (the
 * Skatteverket bankgiro in a Hem row) into tel: links while it parses the
 * server HTML, which cuts a text node React rendered in two: hydration throws
 * error #418 and the tree is rendered again in the browser. The root layout's
 * <head> switches that off for every page. It must stay a tag in the head
 * itself: WebKit honours it only for text parsed after it, and the metadata
 * API's tags are streamed, so they can arrive after body text.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const layout = readFileSync(join(__dirname, '../layout.tsx'), 'utf8')

describe('root layout head', () => {
  it('tells iOS Safari not to turn numbers into tel: links', () => {
    const start = layout.indexOf('<head>')
    const end = layout.indexOf('</head>')
    expect(start, 'the root layout renders no <head>').toBeGreaterThan(-1)
    expect(end).toBeGreaterThan(start)
    expect(layout.slice(start, end)).toMatch(/<meta\s+name="format-detection"\s+content="telephone=no"\s*\/>/)
  })
})
