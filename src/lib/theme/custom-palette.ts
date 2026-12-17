/**
 * Colours a person makes themselves ("Make your own colours": the Your look
 * step of onboarding and Settings > Appearance). They pick two colours, a main
 * colour and a background, and generatePalette turns them into the chrome
 * tokens the four shipped palettes set in globals.css, for light and for dark,
 * by the same Stil v3 recipe: an opaque ink in the main colour's hue, a
 * translucent wash of the main colour for selected and hover, translucent
 * lines of the ink for outlines and dividers, and the main colour itself on
 * buttons and links. The background goes from a light tint, which is the page,
 * to a real colour, which is the side menu and gives the page a lighter shade
 * of itself.
 *
 * Every text colour stays readable (WCAG AA, 4.5:1) on the surfaces it sits
 * on, whatever was picked, and as the app paints them: the plain surface, the
 * main colour's wash over it, and the main colour itself, which a button at
 * rest shows at 88%. (Hovered and pressed, every button is lighter still; that
 * is the shared button's look, the same for the shipped palettes.) The generator moves a colour only as far as that needs, in steps of
 * one point of lightness, and says when it did (notes), so the maker can tell
 * the person. Contrast is measured on the colour the browser paints from the
 * values as written (whole HSL numbers, blended and drawn as 8-bit sRGB), with
 * the app's contrast formula (lib/invoices/contrast-check).
 *
 * Kept on the person's account, with a copy in each browser
 * (account-look.ts, palette-store.ts). Not part of what every page loads: only onboarding,
 * Settings and a person whose chosen palette is their own need it
 * (components/providers/PaletteProvider.tsx).
 */

import { getContrastRatio } from '@/lib/invoices/contrast-check'
import { toSingleLine } from '@/lib/utils'
import { CUSTOM_PALETTE_PREFIX, type CustomPaletteChoice } from './palettes'

export type Rgb = readonly [number, number, number]

/** Whole-number HSL: hue 0-359, saturation and lightness 0-100. */
interface Hsl {
  h: number
  s: number
  l: number
}

/** The tokens a palette sets, as globals.css names them without the leading dashes. */
export const PALETTE_TOKEN_NAMES = [
  'background',
  'foreground',
  'strong',
  'frame',
  'card',
  'card-foreground',
  'popover',
  'popover-foreground',
  'control',
  'primary',
  'primary-foreground',
  'secondary',
  'secondary-foreground',
  'muted',
  'muted-foreground',
  'accent',
  'accent-foreground',
  'border',
  'input',
  'line',
  'line-strong',
  'ring',
  'success',
  'attn',
  'destructive',
] as const

export type PaletteTokenName = (typeof PALETTE_TOKEN_NAMES)[number]
/** Token name to an HSL triplet as globals.css writes them: "231 48% 34%" or "231 48% 34% / 0.1". */
export type PaletteTokens = Record<PaletteTokenName, string>

export interface GeneratedPalette {
  light: PaletteTokens
  dark: PaletteTokens
  notes: {
    /** The background was too dark for the side menu's text in light mode and was lightened. */
    lightenedBackground: boolean
    /** The main colour was too light to read on the background and was darkened (light mode). */
    darkenedMain: boolean
  }
}

/** A palette a person made: what they picked, never the generated tokens. */
export interface CustomPalette {
  id: string
  name: string
  /** '#RRGGBB' */
  main: string
  /** '#RRGGBB' */
  background: string
  /** When it was made, in ms: the order of the list on every device, also after an undo. */
  at: number
}

/** How many the maker lets a person make. A list that grew past it in two tabs at once is still read whole. */
export const MAX_CUSTOM_PALETTES = 12
export const CUSTOM_PALETTE_NAME_MAX = 40

/** The main colour a new palette starts from, and its background. */
export const NEW_PALETTE_MAIN = '#B53764'
export const NEW_PALETTE_BACKGROUND = '#FBF4EE'

/**
 * What the maker's background field holds: white to a real colour, this much
 * saturation across and down to this value. Darker than this it would only be
 * lightened again (lightColours).
 */
export const BACKGROUND_RANGE = { sMax: 0.6, vMin: 0.85 }

/** Text on its surface (WCAG 2.2 AA, 1.4.3). */
export const READABLE_CONTRAST = 4.5
/** How much of the main colour a button shows at rest (components/ui/button, bg-primary/88). */
export const BUTTON_FILL = 0.88
/** How much of a status colour the tag behind its text shows (components/ui: badge, done-chip). */
export const STATUS_TAG = 0.09

const ID_PATTERN = /^[a-z0-9]{1,16}$/

/* ── colour arithmetic ─────────────────────────────────────────────── */

/**
 * A colour code as typed or stored, to '#RRGGBB': six hex digits, with or
 * without '#', either case. Anything else is null.
 */
export function normalizeHex(input: string): string | null {
  const raw = input.trim().replace(/^#/, '')
  return /^[0-9a-fA-F]{6}$/.test(raw) ? `#${raw.toUpperCase()}` : null
}

export function hexToRgb(hex: string): Rgb {
  const h = hex.replace('#', '')
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)]
}

export function rgbToHex([r, g, b]: Rgb): string {
  const hx = (n: number) => Math.round(Math.max(0, Math.min(255, n))).toString(16).padStart(2, '0')
  return `#${hx(r)}${hx(g)}${hx(b)}`.toUpperCase()
}

/** Exact HSL (hue in degrees, saturation and lightness 0-1). */
function rgbToHslExact([r8, g8, b8]: Rgb): [number, number, number] {
  const r = r8 / 255
  const g = g8 / 255
  const b = b8 / 255
  const max = Math.max(r, g, b)
  const min = Math.min(r, g, b)
  const l = (max + min) / 2
  const d = max - min
  if (d === 0) return [0, 0, l]
  const s = d / (1 - Math.abs(2 * l - 1))
  let h: number
  if (max === r) h = ((g - b) / d) % 6
  else if (max === g) h = (b - r) / d + 2
  else h = (r - g) / d + 4
  h *= 60
  if (h < 0) h += 360
  return [h, s, l]
}

function hslToRgb({ h, s, l }: Hsl): Rgb {
  const S = s / 100
  const L = l / 100
  const k = (n: number) => (n + h / 30) % 12
  const a = S * Math.min(L, 1 - L)
  const f = (n: number) => L - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)))
  return [f(0) * 255, f(8) * 255, f(4) * 255]
}

function clampPct(n: number): number {
  return Math.max(0, Math.min(100, Math.round(n)))
}

function hsl(h: number, s: number, l: number): Hsl {
  return { h: ((Math.round(h) % 360) + 360) % 360, s: clampPct(s), l: clampPct(l) }
}

/** Whole-number HSL as the '#RRGGBB' a browser paints it. */
export function hslToHex(h: number, s: number, l: number): string {
  return rgbToHex(hslToRgb({ h, s, l }))
}

/** A colour as the browser paints it: '#RRGGBB'. */
type Painted = string

function painted(c: Hsl): Painted {
  return hslToHex(c.h, c.s, c.l)
}

/** A colour at some opacity over a painted surface, as the browser blends the two (opacity in 8 bits as well). */
function tintOver(c: Hsl, alpha: number, surface: Painted): Painted {
  const a = Math.round(alpha * 255) / 255
  const top = hexToRgb(painted(c))
  const under = hexToRgb(surface)
  const mix = (i: 0 | 1 | 2) => top[i] * a + under[i] * (1 - a)
  return rgbToHex([mix(0), mix(1), mix(2)])
}

function readsOn(c: Hsl, surfaces: Painted[]): boolean {
  const text = painted(c)
  return surfaces.every((s) => getContrastRatio(text, s) >= READABLE_CONTRAST)
}

/**
 * Moves a colour's lightness one point at a time (down when `step` is -1, up
 * when +1) until it reads, or lightness runs out.
 */
function moveUntil(c: Hsl, reads: (c: Hsl) => boolean, step: 1 | -1): Hsl {
  let out = c
  while (!reads(out) && (step < 0 ? out.l > 0 : out.l < 100)) out = { ...out, l: out.l + step }
  return out
}

function triplet(c: Hsl, alpha?: number): string {
  const base = `${c.h} ${c.s}% ${c.l}%`
  return alpha === undefined ? base : `${base} / ${alpha}`
}

/**
 * Hue, saturation and value (0-360, 0-1, 0-1): the maker's colour field is
 * saturation across and value down, its slider the hue.
 */
export type Hsv = readonly [number, number, number]

export function hexToHsv(hex: string): Hsv {
  const [r, g, b] = hexToRgb(hex).map((c) => c / 255)
  const max = Math.max(r, g, b)
  const d = max - Math.min(r, g, b)
  const [h] = rgbToHslExact(hexToRgb(hex))
  return [d === 0 ? 0 : h, max === 0 ? 0 : d / max, max]
}

export function hsvToHex([h, s, v]: Hsv): string {
  const f = (n: number) => {
    const k = (n + h / 60) % 6
    return v - v * s * Math.max(0, Math.min(k, 4 - k, 1))
  }
  return rgbToHex([f(5) * 255, f(3) * 255, f(1) * 255])
}

/* ── the generator ─────────────────────────────────────────────────── */

const WHITE: Hsl = { h: 0, s: 0, l: 100 }

/**
 * The main colour, moved (down when `step` is -1, up when +1) until it reads
 * as text on the surfaces and on its own wash over them (the highlighted name
 * in a list, at bg-primary/10, sits on one no stronger), and the text on it
 * reads, in full and on a button. And that text: white when white reads, else
 * the dark ink.
 */
function mainColour(picked: Hsl, surfaces: Painted[], wash: number, ink: Hsl, step: 1 | -1): [Hsl, Hsl] {
  const over = (c: Hsl, alpha: number) => surfaces.map((s) => tintOver(c, alpha, s))
  const fills = (c: Hsl) => [painted(c), ...over(c, BUTTON_FILL)]
  const textOn = (c: Hsl) => (readsOn(WHITE, fills(c)) ? WHITE : ink)
  const main = moveUntil(
    picked,
    (c) => readsOn(c, [...surfaces, ...over(c, wash)]) && readsOn(textOn(c), fills(c)),
    step,
  )
  return [main, textOn(main)]
}

/**
 * Grey text, moved until it reads on the surfaces and on the main colour's
 * wash over each (a selected row, a tag).
 */
function mutedText(c: Hsl, surfaces: Painted[], main: Hsl, wash: number, step: 1 | -1): Hsl {
  const all = [...surfaces, ...surfaces.map((s) => tintOver(main, wash, s))]
  return moveUntil(c, (m) => readsOn(m, all), step)
}

/** One mode's colours, before they are written out as tokens. */
interface ModeColours {
  background: Hsl
  frame: Hsl
  card: Hsl
  popover: Hsl
  control: Hsl
  foreground: Hsl
  strong: Hsl
  muted: Hsl
  primary: Hsl
  onPrimary: Hsl
  status: StatusColours
}

interface Alphas {
  secondary: number
  wash: number
  line: number
  border: number
  input: number
  lineStrong: number
}

/** How strong a mode's washes of the main colour and lines of the ink are: dark needs a little more of each to show. */
const LIGHT_ALPHA: Alphas = { secondary: 0.1, wash: 0.07, line: 0.09, border: 0.12, input: 0.14, lineStrong: 0.2 }
const DARK_ALPHA: Alphas = { secondary: 0.12, wash: 0.08, line: 0.1, border: 0.12, input: 0.14, lineStrong: 0.2 }
/** And so does a background that is a real colour. */
const STRONG_ALPHA: Alphas = { secondary: 0.15, wash: 0.1, line: 0.13, border: 0.17, input: 0.19, lineStrong: 0.26 }

/** The colours that say something (income, look here, wrong) and are text on the page: as globals.css has them. */
const LIGHT_STATUS = { success: { h: 153, s: 59, l: 30 }, attn: { h: 40, s: 94, l: 28 }, destructive: { h: 8, s: 64, l: 43 } } satisfies Record<string, Hsl>
const DARK_STATUS = { success: { h: 148, s: 57, l: 57 }, attn: { h: 40, s: 86, l: 57 }, destructive: { h: 5, s: 100, l: 72 } } satisfies Record<string, Hsl>
type StatusColours = Record<keyof typeof LIGHT_STATUS, Hsl>

/** Darkened as far as they need to be text on the page and on a card, plain and on a tag in their own colour. */
function statusOn(surfaces: Painted[]): StatusColours {
  const reads = (c: Hsl) => readsOn(c, [...surfaces, ...surfaces.map((s) => tintOver(c, STATUS_TAG, s))])
  return {
    success: moveUntil(LIGHT_STATUS.success, reads, -1),
    attn: moveUntil(LIGHT_STATUS.attn, reads, -1),
    destructive: moveUntil(LIGHT_STATUS.destructive, reads, -1),
  }
}

/** One mode's tokens. */
function tokensOf(c: ModeColours, alpha: Alphas): PaletteTokens {
  return {
    background: triplet(c.background),
    foreground: triplet(c.foreground),
    strong: triplet(c.strong),
    frame: triplet(c.frame),
    card: triplet(c.card),
    'card-foreground': triplet(c.foreground),
    popover: triplet(c.popover),
    'popover-foreground': triplet(c.foreground),
    control: triplet(c.control),
    primary: triplet(c.primary),
    'primary-foreground': triplet(c.onPrimary),
    secondary: triplet(c.primary, alpha.secondary),
    'secondary-foreground': triplet(c.foreground),
    muted: triplet(c.primary, alpha.wash),
    'muted-foreground': triplet(c.muted),
    accent: triplet(c.primary, alpha.wash),
    'accent-foreground': triplet(c.foreground),
    border: triplet(c.foreground, alpha.border),
    input: triplet(c.foreground, alpha.input),
    line: triplet(c.foreground, alpha.line),
    'line-strong': triplet(c.foreground, alpha.lineStrong),
    ring: triplet(c.primary),
    success: triplet(c.status.success),
    attn: triplet(c.status.attn),
    destructive: triplet(c.status.destructive),
  }
}

/** A background this light (or lighter) is the page itself; the side menu is a shade under it. */
const PAGE_AS_PICKED = 88
const MENU_STEP = 4.5
/** At this lightness and below a background is a real colour, and everything on it is at its strongest. */
const REAL_COLOUR = 76
/** How much darker the page gets for each point the side menu goes under its light-tint place. */
const PAGE_FOLLOWS = 0.25

/**
 * The surfaces of light mode, and the main colour on them. A light background
 * is the page, as picked, with the side menu a shade under it. A stronger one
 * is the side menu, as picked, and the page is a lighter shade of the same
 * colour: the tables are read there. Between the two nothing jumps, so a drag
 * over the colour field runs smoothly. The side menu is lightened only as far
 * as its own text needs.
 */
function lightColours(h: number, s: number, l: number, pickedMain: Hsl, inkHue: number, onInk: Hsl) {
  // 0 for a light tint, 1 for a real colour.
  const real = Math.max(0, Math.min(1, (PAGE_AS_PICKED - l) / (PAGE_AS_PICKED - REAL_COLOUR)))
  const between = (tint: number, colour: number) => tint + (colour - tint) * real
  const alpha = Object.fromEntries(
    (Object.keys(LIGHT_ALPHA) as (keyof Alphas)[]).map((k) => [k, Math.round(between(LIGHT_ALPHA[k], STRONG_ALPHA[k]) * 100) / 100]),
  ) as unknown as Alphas

  const menuUnderPage = Math.max(l, PAGE_AS_PICKED) - MENU_STEP
  // Under a light page the menu is a little more colourful than the page; picked itself, it is what was picked.
  const more = 10 * Math.max(0, Math.min(1, (l - menuUnderPage) / MENU_STEP))
  const picked = hsl(h, Math.min(s + more, 100), Math.min(menuUnderPage, l))
  // The quietest text the side menu may have and still look quieter than the rest.
  const menuText = hsl(inkHue, 28, 17)

  let frame = picked
  for (;;) {
    const pageL = Math.max(l, PAGE_AS_PICKED) - Math.max(0, menuUnderPage - frame.l) * PAGE_FOLLOWS
    const background = hsl(h, s, pageL)
    const card = hsl(h, Math.min(s, between(40, 90)), Math.min(pageL + between(2.5, 7), 100))
    const [primary, onPrimary] = mainColour(pickedMain, [background, card].map(painted), alpha.secondary, onInk, -1)
    const readable = moveUntil(frame, (f) => readsOn(menuText, [painted(f), tintOver(primary, alpha.secondary, painted(f))]), 1)
    if (readable.l === frame.l) return { background, frame, card, primary, onPrimary, alpha, real, lightened: frame.l > picked.l }
    // A lighter menu gives a lighter page, and that may take another main colour: once more.
    frame = readable
  }
}

/**
 * The full light and dark token sets for a main colour and a background
 * ('#RRGGBB' each). Light mode keeps the background as picked, as the page or
 * as the side menu (lightColours), and the main colour as picked (darkened
 * only when it would not read on the page). Dark mode takes the hues: a
 * near-black surface in the background's hue, the main colour lifted until it
 * reads on it.
 */
export function generatePalette(main: string, background: string): GeneratedPalette {
  const [mh, msRaw, mlRaw] = rgbToHslExact(hexToRgb(main))
  const [bh, bsRaw, blRaw] = rgbToHslExact(hexToRgb(background))
  const ms = msRaw * 100
  const ml = mlRaw * 100
  const bs = bsRaw * 100
  const bl = blRaw * 100

  // A grey or black main colour has no hue of its own: the ink then takes the
  // background's hue when it has one, else the warm hue of the Neutral ink, and
  // stays nearly grey either way.
  const greyMain = ms < 8
  const inkHue = !greyMain ? mh : bs >= 8 ? bh : 36
  const inkSat = greyMain ? 8 : 22
  // Text on a main colour too light for white text, in both modes.
  const onInk = hsl(inkHue, 30, 8)

  const pickedMain = hsl(mh, ms, ml)
  const { background: page, frame: menu, card, primary: lightPrimary, onPrimary, alpha, real, lightened } = lightColours(bh, bs, bl, pickedMain, inkHue, onInk)
  const light = tokensOf(
    {
      background: page,
      frame: menu,
      card,
      popover: card,
      control: card,
      foreground: hsl(inkHue, inkSat, 14),
      strong: hsl(inkHue, inkSat + 6, 9),
      // Muted text sits on the page, on cards and in the side menu (the frame).
      muted: mutedText(hsl(inkHue, greyMain ? 6 : 14 + 14 * real, 42), [page, menu, card].map(painted), lightPrimary, alpha.secondary, -1),
      primary: lightPrimary,
      onPrimary,
      status: statusOn([page, card].map(painted)),
    },
    alpha,
  )

  const darkBg = hsl(bh, Math.min(bs, 25), 7)
  const darkFrame = hsl(bh, Math.min(bs, 25), 4)
  const darkPopover = hsl(bh, Math.min(bs, 22), 11)
  const [darkPrimary, darkOnPrimary] = mainColour(hsl(mh, ms, Math.max(ml, 62)), [darkBg, darkPopover].map(painted), DARK_ALPHA.secondary, onInk, 1)
  const dark = tokensOf(
    {
      background: darkBg,
      frame: darkFrame,
      card: darkBg,
      popover: darkPopover,
      control: hsl(bh, Math.min(bs, 20), 15),
      foreground: hsl(inkHue, greyMain ? 6 : 18, 89),
      strong: hsl(inkHue, greyMain ? 8 : 22, 95),
      muted: mutedText(hsl(inkHue, greyMain ? 4 : 12, 64), [darkBg, darkFrame, darkPopover].map(painted), darkPrimary, DARK_ALPHA.secondary, 1),
      primary: darkPrimary,
      onPrimary: darkOnPrimary,
      status: DARK_STATUS,
    },
    DARK_ALPHA,
  )

  return {
    light,
    dark,
    notes: {
      lightenedBackground: lightened,
      darkenedMain: lightPrimary.l !== pickedMain.l,
    },
  }
}

/**
 * CSS custom properties for an element that shows a palette in a small
 * picture (a tile, the preview), as a React style object.
 */
export function paletteStyle(tokens: PaletteTokens): Record<string, string> {
  const style: Record<string, string> = {}
  for (const name of PALETTE_TOKEN_NAMES) style[`--${name}`] = tokens[name]
  return style
}

/* ── stored palettes ───────────────────────────────────────────────── */

export function isCustomPaletteChoice(value: unknown): value is CustomPaletteChoice {
  return typeof value === 'string' && value.startsWith(CUSTOM_PALETTE_PREFIX) && ID_PATTERN.test(value.slice(CUSTOM_PALETTE_PREFIX.length))
}

export function customPaletteChoice(id: string): CustomPaletteChoice {
  return `${CUSTOM_PALETTE_PREFIX}${id}`
}

/** The palette in the list a choice names, if it names one a person made. */
export function customPaletteOf(choice: unknown, palettes: readonly CustomPalette[]): CustomPalette | undefined {
  if (!isCustomPaletteChoice(choice)) return undefined
  const id = choice.slice(CUSTOM_PALETTE_PREFIX.length)
  return palettes.find((p) => p.id === id)
}

/** A fresh id for a new palette: eight letters and digits, not one already in the list. */
export function newCustomPaletteId(existing: readonly CustomPalette[], random: () => number = Math.random): string {
  const taken = new Set(existing.map((p) => p.id))
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789'
  for (;;) {
    let id = ''
    for (let i = 0; i < 8; i++) id += alphabet[Math.floor(random() * alphabet.length)]
    if (!taken.has(id)) return id
  }
}

/** What a palette made now gets besides what was picked: its id and its time. */
export function newCustomPalette(existing: readonly CustomPalette[]): Pick<CustomPalette, 'id' | 'at'> {
  return { id: newCustomPaletteId(existing), at: Date.now() }
}

/** A name as typed, trimmed and cut to the limit; empty stays empty (the caller names it). */
export function cleanPaletteName(name: string): string {
  return toSingleLine(name).slice(0, CUSTOM_PALETTE_NAME_MAX).trim()
}

/**
 * The name a new palette gets when none is typed: the base ("My colours"),
 * then the base with 2, 3 and on, the first one the list does not use.
 */
export function nextPaletteName(existing: readonly CustomPalette[], base: string): string {
  const used = new Set(existing.map((p) => p.name.trim().toLowerCase()))
  if (!used.has(base.toLowerCase())) return base
  for (let n = 2; n < 100; n++) {
    const name = `${base} ${n}`
    if (!used.has(name.toLowerCase())) return name
  }
  return base
}

/**
 * The stored list as this build reads it: valid entries only (a known id
 * shape, a name, two colour codes), the first of any repeated id. Anything
 * unreadable is an empty list, never an error.
 */
export function readCustomPalettes(raw: string | null | undefined): CustomPalette[] {
  if (!raw) return []
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    // A value this build cannot parse (edited by hand, or cut short): no saved palettes, as documented above.
    return []
  }
  return Array.isArray(parsed) ? validPalettes(parsed) : []
}

/** The entries that are palettes, as readCustomPalettes says, in the order they were made. */
export function validPalettes(entries: readonly unknown[]): CustomPalette[] {
  const out: CustomPalette[] = []
  const seen = new Set<string>()
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue
    const { id, name, main, background, at } = entry as Record<string, unknown>
    if (typeof id !== 'string' || !ID_PATTERN.test(id) || seen.has(id)) continue
    if (typeof name !== 'string' || typeof main !== 'string' || typeof background !== 'string') continue
    const m = normalizeHex(main)
    const b = normalizeHex(background)
    const n = cleanPaletteName(name)
    if (!m || !b || !n) continue
    seen.add(id)
    // Made before the time was kept: by its place in the list, before every one that has it.
    out.push({ id, name: n, main: m, background: b, at: typeof at === 'number' && Number.isSafeInteger(at) && at >= 0 ? at : out.length })
  }
  return inOrderMade(out)
}

/** In the order they were made, the same on every device. */
export function inOrderMade(palettes: readonly CustomPalette[]): CustomPalette[] {
  return [...palettes].sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : 1))
}

/** An HSL triplet as generatePalette writes one, with an optional alpha. */
export const TOKEN_VALUE_PATTERN = /^\d{1,3} \d{1,3}% \d{1,3}%( \/ (0|1|0?\.\d{1,3}))?$/

/**
 * The CSS that puts a palette a person made on the page: the light tokens
 * under data-palette="custom", the dark ones under .dark as well (written
 * after, so they win in dark mode, as the shipped palettes' blocks do).
 */
export function customPaletteCss(tokens: Pick<GeneratedPalette, 'light' | 'dark'>): string {
  const block = (t: PaletteTokens) =>
    PALETTE_TOKEN_NAMES.filter((n) => TOKEN_VALUE_PATTERN.test(t[n]))
      .map((n) => `--${n}:${t[n]};`)
      .join('')
  return `:root[data-palette="custom"]{${block(tokens.light)}}.dark[data-palette="custom"]{${block(tokens.dark)}}`
}
