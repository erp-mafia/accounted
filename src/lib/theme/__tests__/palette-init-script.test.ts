import { describe, expect, it } from 'vitest'
import { customPaletteCss, generatePalette } from '@/lib/theme/custom-palette'
import { paletteInitScript } from '@/lib/theme/palette-init-script'
import { CUSTOM_PALETTE_CSS_STORAGE_KEY, CUSTOM_PALETTE_STYLE_ID, PALETTE_STORAGE_KEY } from '@/lib/theme/palettes'

/** Runs the no-flash script against a stored state and returns what it put on the page. */
function run(stored: Record<string, string>, { blocked = false } = {}) {
  const dataset: Record<string, string> = {}
  const head: { id: string; textContent: string }[] = []
  const window = {
    localStorage: {
      getItem: (key: string) => {
        if (blocked) throw new Error('SecurityError')
        return key in stored ? stored[key] : null
      },
    },
  }
  const document = {
    documentElement: { dataset },
    getElementById: (id: string) => head.find((el) => el.id === id) ?? null,
    createElement: () => ({ id: '', textContent: '' }),
    head: { appendChild: (el: { id: string; textContent: string }) => { if (!head.includes(el)) head.push(el) } },
  }
  new Function('window', 'document', paletteInitScript())(window, document)
  return { palette: dataset.palette, style: head.find((el) => el.id === CUSTOM_PALETTE_STYLE_ID)?.textContent ?? null }
}

const css = customPaletteCss(generatePalette('#C23B6B', '#FBF4EE'))
const saved = JSON.stringify({ id: 'ab12cd34', css })

describe('paletteInitScript', () => {
  it('puts a shipped palette on the page as before', () => {
    expect(run({ [PALETTE_STORAGE_KEY]: 'forest' })).toEqual({ palette: 'forest', style: null })
  })

  it('puts a palette a person made on the page, with the CSS the app wrote', () => {
    expect(run({ [PALETTE_STORAGE_KEY]: 'custom:ab12cd34', [CUSTOM_PALETTE_CSS_STORAGE_KEY]: saved })).toEqual({
      palette: 'custom',
      style: css,
    })
  })

  it('falls back to the default when the saved CSS belongs to another palette, is missing or unreadable', () => {
    expect(run({ [PALETTE_STORAGE_KEY]: 'custom:other1', [CUSTOM_PALETTE_CSS_STORAGE_KEY]: saved }).palette).toBe('neutral')
    expect(run({ [PALETTE_STORAGE_KEY]: 'custom:ab12cd34' }).palette).toBe('neutral')
    expect(run({ [PALETTE_STORAGE_KEY]: 'custom:ab12cd34', [CUSTOM_PALETTE_CSS_STORAGE_KEY]: '{oops' }).palette).toBe('neutral')
    expect(run({ [PALETTE_STORAGE_KEY]: 'sepia' }).palette).toBe('neutral')
    expect(run({}, { blocked: true }).palette).toBe('neutral')
  })

  it('puts nothing but colours into the page', () => {
    for (const tampered of [
      `${css}body{background:url(https://x.example)}`,
      css.replace('--primary:', '--primary:red;}body{display:none;--x:'),
      { not: 'css' },
    ]) {
      const out = run({ [PALETTE_STORAGE_KEY]: 'custom:ab12cd34', [CUSTOM_PALETTE_CSS_STORAGE_KEY]: JSON.stringify({ id: 'ab12cd34', css: tampered }) })
      expect(out).toEqual({ palette: 'neutral', style: null })
    }
  })
})
