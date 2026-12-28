import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { getContrastRatio } from '@/lib/invoices/contrast-check'
import {
  BACKGROUND_RANGE,
  BUTTON_FILL,
  MAX_CUSTOM_PALETTES,
  NEW_PALETTE_BACKGROUND,
  NEW_PALETTE_MAIN,
  PALETTE_TOKEN_NAMES,
  READABLE_CONTRAST,
  STATUS_TAG,
  TOKEN_VALUE_PATTERN,
  cleanPaletteName,
  customPaletteChoice,
  customPaletteCss,
  customPaletteOf,
  generatePalette,
  hexToHsv,
  hexToRgb,
  hslToHex,
  hsvToHex,
  isCustomPaletteChoice,
  newCustomPaletteId,
  nextPaletteName,
  normalizeHex,
  readCustomPalettes,
  rgbToHex,
  type PaletteTokens,
} from '@/lib/theme/custom-palette'
import { CUSTOM_PALETTE_CSS_PATTERN } from '@/lib/theme/palette-init-script'
import { PALETTE_SWATCHES } from '@/lib/theme/palette-swatches'
import { PALETTE_VALUES } from '@/lib/theme/palettes'

/** How much of the main colour a filled button shows at rest, hovered and pressed, as components/ui/button paints it. */
const BUTTON_FILLS = (() => {
  const button = readFileSync(path.join(process.cwd(), 'src/components/ui/button.tsx'), 'utf8')
  const classes = /default:\s*"([^"]+)"/.exec(button)![1].split(' ')
  return ([['at rest', ''], ['hovered', 'hover:'], ['pressed', 'active:']] as const).map(([state, prefix]) => {
    const fill = classes.map((c) => /^bg-primary(?:\/(\d+))?$/.exec(c.startsWith(prefix) ? c.slice(prefix.length) : '')).find(Boolean)
    if (!fill) throw new Error(`the filled button sets no fill ${state}`)
    return [state, Number(fill[1] ?? 100) / 100] as const
  })
})()

/** What the no-flash script takes from storage. */
const SCRIPT_TAKES = new RegExp(CUSTOM_PALETTE_CSS_PATTERN)

/** A token as the browser paints it over a surface: its colour, blended in at its own opacity and any the app adds. */
function paint(token: string, surface = '#FFFFFF', opacity = 1): string {
  const m = /^(\d+) (\d+)% (\d+)%(?: \/ ([\d.]+))?$/.exec(token)
  if (!m) throw new Error(`not a colour token: ${token}`)
  const alpha = Math.round(opacity * Number(m[4] ?? 1) * 255) / 255
  const top = hexToRgb(hslToHex(Number(m[1]), Number(m[2]), Number(m[3])))
  const under = hexToRgb(surface)
  const mix = (i: 0 | 1 | 2) => top[i] * alpha + under[i] * (1 - alpha)
  return rgbToHex([mix(0), mix(1), mix(2)])
}

/** The text of a filled button on a surface, at rest, hovered and pressed. */
function buttonReadings(t: PaletteTokens, name: 'background' | 'card' | 'popover'): [string, string, string][] {
  return BUTTON_FILLS.map(([state, fill]) => [
    `the text of a button ${state} on ${name}`,
    paint(t['primary-foreground']),
    paint(t.primary, paint(t[name]), fill),
  ])
}

/** Every text of a palette on every surface the app draws it on, as painted: [what, text, surface]. */
function readings(t: PaletteTokens): [string, string, string][] {
  const out: [string, string, string][] = [['text on the main colour', paint(t['primary-foreground']), paint(t.primary)]]
  for (const name of ['background', 'frame', 'card', 'popover'] as const) {
    const plain = paint(t[name])
    const selected = paint(t.secondary, plain)
    for (const text of ['foreground', 'strong', 'muted-foreground'] as const) {
      out.push([`${text} on ${name}`, paint(t[text]), plain], [`${text} on a selected row on ${name}`, paint(t[text]), selected])
    }
    // The side menu (the frame) has no text in the main colour and no filled button.
    if (name === 'frame') continue
    out.push(
      [`the main colour on ${name}`, paint(t.primary), plain],
      [`the main colour on a selected row on ${name}`, paint(t.primary), selected],
      ...buttonReadings(t, name),
    )
  }
  return out
}

const hslOf = (token: string) => token.match(/\d+/g)!.slice(0, 3).map(Number)

// A fixed sequence, so a failure names inputs that reproduce.
function seeded(seed: number) {
  let s = seed
  return () => {
    s = (s * 1664525 + 1013904223) % 4294967296
    return s / 4294967296
  }
}

/** The colours that say something, as text on the pages and on a tag in their own colour. */
function statusReadings(t: PaletteTokens): [string, string, string][] {
  return (['background', 'card'] as const).flatMap((name) =>
    (['success', 'attn', 'destructive'] as const).flatMap((status): [string, string, string][] => {
      const plain = paint(t[name])
      return [
        [`${status} on ${name}`, paint(t[status]), plain],
        [`${status} on its own tag on ${name}`, paint(t[status]), paint(t[status], plain, STATUS_TAG)],
      ]
    }),
  )
}

const EDGE_COLOURS = ['#000000', '#FFFFFF', '#FFFF00', '#00FFFF', '#FF0000', '#0000FF', '#808080', '#17140F', '#F7F5EF', '#C23B6B', '#FBF4EE', '#1F5FA8', '#7FFF00']

describe('generatePalette', () => {
  it('keeps every text colour readable on its surfaces, light and dark, for any two colours', () => {
    const random = seeded(20261216)
    const pairs: [string, string][] = []
    for (const main of EDGE_COLOURS) for (const bg of EDGE_COLOURS) pairs.push([main, bg])
    for (let i = 0; i < 3000; i++) {
      pairs.push([rgbToHex([random() * 255, random() * 255, random() * 255]), rgbToHex([random() * 255, random() * 255, random() * 255])])
    }
    const failures: string[] = []
    for (const [main, bg] of pairs) {
      const generated = generatePalette(main, bg)
      if (!SCRIPT_TAKES.test(customPaletteCss(generated))) {
        failures.push(`${main} on ${bg}: the CSS is not what the no-flash script accepts`)
      }
      for (const mode of ['light', 'dark'] as const) {
        for (const [what, text, surface] of [...readings(generated[mode]), ...statusReadings(generated[mode])]) {
          const ratio = getContrastRatio(text, surface)
          if (ratio < READABLE_CONTRAST) failures.push(`${main} on ${bg}, ${mode}: ${what} is ${ratio.toFixed(2)}`)
        }
      }
    }
    expect(failures.slice(0, 10)).toEqual([])
  })

  it('writes every token, each in the form the no-flash script accepts', () => {
    for (const [main, bg] of [['#C23B6B', '#FBF4EE'], ['#000000', '#000000'], ['#FFFFFF', '#FFFFFF']]) {
      const generated = generatePalette(main, bg)
      for (const mode of ['light', 'dark'] as const) {
        expect(Object.keys(generated[mode]).sort()).toEqual([...PALETTE_TOKEN_NAMES].sort())
        for (const name of PALETTE_TOKEN_NAMES) expect(generated[mode][name]).toMatch(TOKEN_VALUE_PATTERN)
      }
    }
  })

  it('keeps a light background and a readable main colour exactly as picked, and says nothing', () => {
    const generated = generatePalette('#1F5FA8', '#F4F7FB')
    expect(generated.notes).toEqual({ lightenedBackground: false, darkenedMain: false })
    // #1F5FA8 is hsl(212 69% 39%), #F4F7FB hsl(214 47% 97%).
    expect(generated.light.primary).toBe('212 69% 39%')
    expect(generated.light.background).toBe('214 47% 97%')
    expect(generated.light.secondary).toBe('212 69% 39% / 0.1')
  })

  it('makes a background that is a real colour the side menu, as picked, with the page a lighter shade of it', () => {
    const { light, notes } = generatePalette('#8A0A57', '#FB89A7')
    expect(notes).toEqual({ lightenedBackground: false, darkenedMain: false })
    // #FB89A7 is hsl(344 93% 76%).
    expect(light.frame).toBe('344 93% 76%')
    const [h, s, l] = hslOf(light.background)
    expect([h, s]).toEqual([344, 93])
    expect(l).toBeGreaterThanOrEqual(84)
    expect(l).toBeLessThanOrEqual(88)
  })

  it('gets stronger as the background does, without a jump, all the way across the colour field', () => {
    for (let hue = 0; hue < 360; hue += 24) {
      let before: { menu: number; page: number } | null = null
      for (let s = 0; s <= BACKGROUND_RANGE.sMax; s += 0.01) {
        const { light } = generatePalette('#8A0A57', hsvToHex([hue, s, 1]))
        const now = { menu: hslOf(light.frame)[2], page: hslOf(light.background)[2] }
        if (before) {
          expect(now.menu, `menu at hue ${hue}, saturation ${s.toFixed(2)}`).toBeLessThanOrEqual(before.menu + 1)
          expect(Math.abs(now.menu - before.menu)).toBeLessThanOrEqual(2)
          expect(now.page, `page at hue ${hue}, saturation ${s.toFixed(2)}`).toBeLessThanOrEqual(before.page + 1)
          expect(Math.abs(now.page - before.page)).toBeLessThanOrEqual(2)
        }
        expect(now.page, 'the page stays lighter than the side menu').toBeGreaterThan(now.menu)
        before = now
      }
    }
  })

  it('keeps the colours that say something as good as the app has them on a light page, and darkens them on a strong one', () => {
    const css = readFileSync(path.join(process.cwd(), 'src/app/globals.css'), 'utf8')
    const shipped = (name: string) => [...css.matchAll(new RegExp(`^  --${name}: ([^;]+);`, 'gm'))].map((m) => m[1])
    const { light, dark } = generatePalette('#1F5FA8', '#F4F7FB')
    const strong = generatePalette('#8A0A57', '#FB89A7').light
    for (const name of ['success', 'attn', 'destructive'] as const) {
      const [h, s, l] = hslOf(shipped(name)[0])
      expect(hslOf(light[name]).slice(0, 2)).toEqual([h, s])
      expect(l - hslOf(light[name])[2]).toBeLessThanOrEqual(1)
      expect(dark[name]).toBe(shipped(name)[1])
      expect(hslOf(strong[name])[2]).toBeLessThan(hslOf(light[name])[2])
    }
  })

  it('says when it lightened a dark background or darkened a light main colour', () => {
    expect(generatePalette('#1F5FA8', '#333333').notes.lightenedBackground).toBe(true)
    expect(generatePalette('#FFD54F', '#FFFFFF').notes.darkenedMain).toBe(true)
  })

  it('gives a grey or black main colour a nearly grey ink, not a red one', () => {
    const { light } = generatePalette('#000000', '#FFFFFF')
    const [, s] = /^(\d+) (\d+)%/.exec(light.foreground)!.slice(1).map(Number)
    expect(s).toBeLessThanOrEqual(8)
  })
})

describe('the ready colours', () => {
  const { main, background } = PALETTE_SWATCHES

  const changed = (note: 'darkenedMain' | 'lightenedBackground', backgrounds: typeof background) =>
    main.flatMap((m) => backgrounds.filter((b) => generatePalette(m.hex, b.hex).notes[note]).map((b) => `${m.key} on ${b.key}`))
  const tints = background.filter((b) => hexToHsv(b.hex)[1] < 0.1)

  it('are five light tints and five real colours for a background', () => {
    expect([tints.length, background.length]).toEqual([5, 10])
  })

  it('every background has its place in the colour field, so a drag starts from the dot that was picked', () => {
    for (const { hex } of background) {
      const [, s, v] = hexToHsv(hex)
      expect(s, hex).toBeLessThanOrEqual(BACKGROUND_RANGE.sMax + 0.002)
      expect(v, hex).toBeGreaterThanOrEqual(BACKGROUND_RANGE.vMin)
    }
  })

  it('every background stays as it is under every main colour', () => {
    expect(changed('lightenedBackground', background)).toEqual([])
  })

  it('every main colour reads as it is on every tint', () => {
    expect(changed('darkenedMain', tints)).toEqual([])
  })

  it('come back from the colour field as themselves, so the picked one keeps its check', () => {
    for (const { hex } of [...main, ...background]) expect(hsvToHex(hexToHsv(hex))).toBe(hex)
  })

  it('hold the colours a new palette starts from', () => {
    expect(main.map((s) => s.hex)).toContain(NEW_PALETTE_MAIN)
    expect(background.map((s) => s.hex)).toContain(NEW_PALETTE_BACKGROUND)
  })
})

describe('what is measured is what is painted', () => {
  // Read back as pixels from Chrome 159 for hsl(h s% l%).
  it.each([
    [85, 92, 61, '#ABF740'],
    [162, 55, 61, '#65D2B1'],
    [300, 36, 18, '#3E1D3E'],
    [218, 93, 26, '#053280'],
    [136, 100, 48, '#00F541'],
  ])('hsl(%i %i%% %i%%) is %s', (h, s, l, hex) => {
    expect(hslToHex(h, s, l)).toBe(hex)
  })

  it('a button shows as much of the main colour as components/ui/button paints', () => {
    const button = readFileSync(path.join(process.cwd(), 'src/components/ui/button.tsx'), 'utf8')
    expect(button).toContain(`"bg-primary/${Math.round(BUTTON_FILL * 100)} text-primary-foreground`)
  })
})

describe('colour codes', () => {
  it.each([
    ['C23B6B', '#C23B6B'],
    ['#c23b6b', '#C23B6B'],
    ['  #C23B6B ', '#C23B6B'],
  ])('reads %s as %s', (input, hex) => {
    expect(normalizeHex(input)).toBe(hex)
  })

  it.each(['', '#', 'f0a', 'C23B6', 'C23B6BB', 'GGGGGG', 'red', 'hsl(0 0% 0%)'])('refuses %s', (input) => {
    expect(normalizeHex(input)).toBeNull()
  })
})

describe('stored palettes', () => {
  const good = { id: 'ab12cd34', name: 'Studio Malm', main: '#1f5fa8', background: 'FBF4EE', at: 1797500000000 }

  it('reads valid entries and writes their colour codes the one way', () => {
    expect(readCustomPalettes(JSON.stringify([good]))).toEqual([
      { id: 'ab12cd34', name: 'Studio Malm', main: '#1F5FA8', background: '#FBF4EE', at: 1797500000000 },
    ])
  })

  it('reads back every palette that was stored, also more than the maker lets a person make', () => {
    const many = Array.from({ length: MAX_CUSTOM_PALETTES + 3 }, (_, i) => ({ ...good, id: `p${i}`, at: i }))
    expect(readCustomPalettes(JSON.stringify(many)).map((p) => p.id)).toEqual(many.map((p) => p.id))
  })

  it('puts them in the order they were made; one without a time, by its place and before the rest', () => {
    const { at: _at, ...old } = good
    const list = [{ ...good, id: 'b2', at: 1797500000002 }, { ...old, id: 'a1' }, { ...old, id: 'a2' }, { ...good, id: 'b1', at: 1797500000001 }]
    expect(readCustomPalettes(JSON.stringify(list)).map((p) => p.id)).toEqual(['a1', 'a2', 'b1', 'b2'])
    for (const at of [-1, 1.5, 'soon', null]) expect(readCustomPalettes(JSON.stringify([{ ...good, at }]))[0].at).toBe(0)
  })

  it('drops what it cannot read and the second of a repeated id', () => {
    expect(
      readCustomPalettes(
        JSON.stringify([
          good,
          { ...good, name: 'Again' },
          { ...good, id: 'BAD ID' },
          { ...good, id: 'x1', main: 'blue' },
          { ...good, id: 'x2', name: '   ' },
          null,
          'text',
        ]),
      ).map((p) => p.name),
    ).toEqual(['Studio Malm'])
    expect(readCustomPalettes('{not json')).toEqual([])
    expect(readCustomPalettes('{"id":"a"}')).toEqual([])
    expect(readCustomPalettes(null)).toEqual([])
  })

  it('names a new palette after the ones already there', () => {
    const list = [{ ...good, name: 'My colours' }, { ...good, id: 'b', name: 'my colours 2' }]
    expect(nextPaletteName([], 'My colours')).toBe('My colours')
    expect(nextPaletteName(list, 'My colours')).toBe('My colours 3')
  })

  it('cleans a typed name', () => {
    expect(cleanPaletteName('  Studio   Malm  ')).toBe('Studio Malm')
    expect(cleanPaletteName('x'.repeat(60))).toHaveLength(40)
  })

  it('makes ids the list does not hold, and choices that point at them', () => {
    let calls = 0
    // The first id drawn is taken: a second one is drawn.
    const random = () => (calls++ < 8 ? 0 : 0.5)
    const id = newCustomPaletteId([{ ...good, id: 'aaaaaaaa' }], random)
    expect(id).not.toBe('aaaaaaaa')
    expect(customPaletteOf(customPaletteChoice(id), [good, { ...good, id }])?.id).toBe(id)
    expect(customPaletteOf('custom:zz99zz99', [good])).toBeUndefined()
    expect(customPaletteOf('neutral', [good])).toBeUndefined()
    expect(isCustomPaletteChoice('custom:ab12cd34')).toBe(true)
    for (const v of ['custom:', 'custom:<x>', 'neutral', ...PALETTE_VALUES, null]) expect(isCustomPaletteChoice(v)).toBe(false)
  })
})

describe('customPaletteCss', () => {
  it('puts the dark tokens after the light ones, so .dark wins in dark mode', () => {
    const css = customPaletteCss(generatePalette('#C23B6B', '#FBF4EE'))
    expect(css.indexOf(':root[data-palette="custom"]')).toBe(0)
    expect(css.indexOf('.dark[data-palette="custom"]')).toBeGreaterThan(0)
  })

  it('leaves out a value that is not a colour', () => {
    const generated = generatePalette('#C23B6B', '#FBF4EE')
    const css = customPaletteCss({ ...generated, light: { ...generated.light, primary: 'red;} body{display:none' } })
    expect(css).not.toContain('display')
    expect(css).not.toContain('--primary:red')
  })

  it('is what the no-flash script takes, and nothing else is', () => {
    const css = customPaletteCss(generatePalette('#C23B6B', '#FBF4EE'))
    expect(css).toMatch(SCRIPT_TAKES)
    for (const tampered of [
      `${css}body{background:url(https://x.example)}`,
      css.replace('--primary:', '--primary:url(https://x.example);--x:'),
      css.replace('--primary:', 'display:'),
      css.replace(':root[data-palette="custom"]', 'body'),
      '',
    ]) {
      expect(tampered).not.toMatch(SCRIPT_TAKES)
    }
  })
})

describe('globals.css', () => {
  const css = readFileSync(path.join(process.cwd(), 'src/app/globals.css'), 'utf8')
  const tokensOf = (selector: string) => {
    const start = css.indexOf(selector)
    expect(start).toBeGreaterThan(-1)
    const block = css.slice(css.indexOf('{', start) + 1, css.indexOf('\n}', start))
    return Object.fromEntries([...block.matchAll(/--([a-z-]+):\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()]))
  }

  // Neutral is the default of :root and .dark, and its own blocks (which the
  // page always uses, data-palette being set before the first paint) repeat
  // it for the previews: the two copies must not drift.
  it.each([
    ['\n:root {', ':root[data-palette="neutral"]'],
    ['\n.dark {', '.dark[data-palette="neutral"]'],
  ])('the default %j and %s set the same palette tokens', (defaults, neutral) => {
    const a = tokensOf(defaults)
    const b = tokensOf(neutral)
    expect(PALETTE_TOKEN_NAMES.filter((n) => a[n] !== b[n])).toEqual([])
  })

  // The fill used to get lighter under the pointer, and Forest's fell to 4.12:1.
  it.each(PALETTE_VALUES.flatMap((p) => [`:root[data-palette="${p}"]`, `.dark[data-palette="${p}"]`]))(
    'keeps the text of a filled button readable at rest, hovered and pressed in %s',
    (selector) => {
      const t = tokensOf(selector) as PaletteTokens
      const unreadable = (['background', 'card', 'popover'] as const)
        .flatMap((name) => buttonReadings(t, name))
        .map(([what, text, surface]) => [what, getContrastRatio(text, surface)] as const)
        .filter(([, ratio]) => ratio < READABLE_CONTRAST)
        .map(([what, ratio]) => `${what} is ${ratio.toFixed(2)}`)
      expect(unreadable).toEqual([])
    },
  )

  // A colour of its own here stood as a light band over every tinted page.
  it('draws the frosted bars from the page colour of the palette, in one place', () => {
    expect(css.match(/--material:[^;]+;/g)).toEqual(['--material: color-mix(in srgb, hsl(var(--background)) 72%, transparent);'])
  })

  // A preview of one palette inside a page in another shows only the tokens
  // its block sets: every block sets them all.
  it.each(PALETTE_VALUES.flatMap((p) => [[p, `:root[data-palette="${p}"]`], [p, `.dark[data-palette="${p}"]`]]))(
    'the %s block %s sets every palette token',
    (_palette, selector) => {
      const start = css.indexOf(selector)
      expect(start).toBeGreaterThan(-1)
      const block = css.slice(css.indexOf('{', start) + 1, css.indexOf('}', start))
      const set = new Set([...block.matchAll(/--([a-z-]+):/g)].map((m) => m[1]))
      expect(PALETTE_TOKEN_NAMES.filter((n) => !set.has(n))).toEqual([])
    },
  )
})

describe('hsv', () => {
  it.each(['#C23B6B', '#FBF4EE', '#000000', '#FFFFFF', '#1F5FA8', '#808080'])('round-trips %s', (hex) => {
    expect(hsvToHex(hexToHsv(hex))).toBe(hex)
  })
})
