import { beforeEach, describe, expect, it, vi } from 'vitest'
import { customPaletteCss, generatePalette, type CustomPalette } from '@/lib/theme/custom-palette'
import {
  CUSTOM_PALETTES_STORAGE_KEY,
  CUSTOM_PALETTE_CSS_STORAGE_KEY,
  CUSTOM_PALETTE_STYLE_ID,
  PALETTE_CHANGE_EVENT,
  PALETTE_STORAGE_KEY,
} from '@/lib/theme/palettes'

const malm: CustomPalette = { id: 'ab12cd34', name: 'Studio Malm', main: '#1B6F8A', background: '#FBF4EE', at: 2 }
const norr: CustomPalette = { id: 'ef56gh78', name: 'Byrå Norr', main: '#7A3E9D', background: '#F4F7FB', at: 1 }
const cssOf = (p: CustomPalette) => customPaletteCss(generatePalette(p.main, p.background))

/** A page with storage, <html> and <head>, as far as the store touches them. */
function page(stored: Record<string, string> = {}) {
  const storage = new Map(Object.entries(stored))
  /** `full`: only a short text still fits. */
  const state = { blocked: false, full: false, events: 0 }
  const styles: { id: string; textContent: string; remove: () => void }[] = []
  const dataset: Record<string, string> = {}
  const guard = () => {
    if (state.blocked) throw new Error('SecurityError')
  }
  vi.stubGlobal('window', {
    localStorage: {
      getItem: (key: string) => (guard(), storage.get(key) ?? null),
      setItem: (key: string, value: string) => {
        guard()
        if (state.full && value.length > 40) throw new Error('QuotaExceededError')
        storage.set(key, value)
      },
      removeItem: (key: string) => (guard(), void storage.delete(key)),
    },
    dispatchEvent: (event: Event) => {
      if (event.type === PALETTE_CHANGE_EVENT) state.events += 1
      return true
    },
  })
  vi.stubGlobal('document', {
    documentElement: { dataset },
    getElementById: (id: string) => styles.find((s) => s.id === id) ?? null,
    createElement: () => {
      const style = { id: '', textContent: '', remove: () => void styles.splice(styles.indexOf(style), 1) }
      return style
    },
    head: { appendChild: (style: (typeof styles)[number]) => void styles.push(style) },
  })
  const css = () => styles.find((s) => s.id === CUSTOM_PALETTE_STYLE_ID)?.textContent ?? null
  const putStyle = (text: string) => void styles.push({ id: CUSTOM_PALETTE_STYLE_ID, textContent: text, remove: () => void styles.splice(0) })
  return { storage, state, dataset, css, putStyle }
}

/** The store as a fresh tab loads it. */
async function store() {
  vi.resetModules()
  return import('@/lib/theme/palette-store')
}

beforeEach(() => {
  vi.unstubAllGlobals()
})

describe('the palette store', () => {
  it('reads nothing chosen, a shipped palette, and one a person made', async () => {
    page()
    expect((await store()).getPaletteState()).toEqual({ palette: 'neutral', customPalettes: [] })
    page({ [PALETTE_STORAGE_KEY]: 'forest' })
    expect((await store()).getPaletteState()).toEqual({ palette: 'forest', customPalettes: [] })
    page({ [PALETTE_STORAGE_KEY]: 'custom:ab12cd34', [CUSTOM_PALETTES_STORAGE_KEY]: JSON.stringify([malm]) })
    expect((await store()).getPaletteState()).toEqual({ palette: 'custom:ab12cd34', customPalettes: [malm] })
  })

  it('reads a palette that is not in the list, or not a palette, as the default', async () => {
    page({ [PALETTE_STORAGE_KEY]: 'custom:gone1', [CUSTOM_PALETTES_STORAGE_KEY]: JSON.stringify([malm]) })
    expect((await store()).getPaletteState().palette).toBe('neutral')
    page({ [PALETTE_STORAGE_KEY]: 'sepia' })
    expect((await store()).getPaletteState().palette).toBe('neutral')
  })

  it('gives the same object until storage changes, and sees what another tab stored', async () => {
    const { storage } = page({ [PALETTE_STORAGE_KEY]: 'sand' })
    const { getPaletteState } = await store()
    const before = getPaletteState()
    expect(getPaletteState()).toBe(before)
    storage.set(PALETTE_STORAGE_KEY, 'indigo')
    expect(getPaletteState()).toEqual({ palette: 'indigo', customPalettes: [] })
  })

  it('adds a palette and chooses it in one change: stored, on the page, told once', async () => {
    const p = page()
    const s = await store()
    s.changeCustomPalettes(() => [malm], 'custom:ab12cd34')
    expect(s.getPaletteState()).toEqual({ palette: 'custom:ab12cd34', customPalettes: [malm] })
    expect(p.dataset.palette).toBe('custom')
    expect(p.css()).toBe(cssOf(malm))
    expect(JSON.parse(p.storage.get(CUSTOM_PALETTE_CSS_STORAGE_KEY)!)).toEqual({ id: 'ab12cd34', css: cssOf(malm) })
    expect(p.state.events).toBe(1)
  })

  it('falls back to the default when the chosen palette is removed, and takes its CSS away', async () => {
    const p = page()
    const s = await store()
    s.changeCustomPalettes(() => [malm], 'custom:ab12cd34')
    s.changeCustomPalettes(() => [])
    expect(s.getPaletteState()).toEqual({ palette: 'neutral', customPalettes: [] })
    expect(p.dataset.palette).toBe('neutral')
    expect(p.css()).toBeNull()
    expect(p.storage.has(CUSTOM_PALETTE_CSS_STORAGE_KEY)).toBe(false)
  })

  it('refuses a palette that does not exist', async () => {
    page({ [PALETTE_STORAGE_KEY]: 'sand' })
    const s = await store()
    s.setPalette('custom:gone1')
    expect(s.getPaletteState().palette).toBe('neutral')
  })

  it('puts the palette already chosen on the page again when the page has missed it', async () => {
    const p = page({ [PALETTE_STORAGE_KEY]: 'custom:ab12cd34', [CUSTOM_PALETTES_STORAGE_KEY]: JSON.stringify([malm]) })
    const s = await store()
    p.dataset.palette = 'forest'
    s.setPalette('custom:ab12cd34')
    expect(p.dataset.palette).toBe('custom')
    expect(p.css()).toBe(cssOf(malm))
  })

  it("never writes over another tab's palettes: a change starts from the list as it is, a choice leaves it alone", async () => {
    const p = page({ [PALETTE_STORAGE_KEY]: 'sand' })
    const s = await store()
    expect(s.getPaletteState().customPalettes).toEqual([])
    p.storage.set(CUSTOM_PALETTES_STORAGE_KEY, JSON.stringify([norr]))
    s.setPalette('indigo')
    expect(JSON.parse(p.storage.get(CUSTOM_PALETTES_STORAGE_KEY)!)).toEqual([norr])
    s.changeCustomPalettes((now) => [...now, malm], 'custom:ab12cd34')
    expect(JSON.parse(p.storage.get(CUSTOM_PALETTES_STORAGE_KEY)!)).toEqual([norr, malm])
  })

  it('holds what a full storage would not take, without saving a choice the next load could not find', async () => {
    const p = page({ [PALETTE_STORAGE_KEY]: 'sand' })
    p.state.full = true
    const s = await store()
    s.changeCustomPalettes(() => [malm], 'custom:ab12cd34')
    expect(s.getPaletteState().palette).toBe('custom:ab12cd34')
    expect(p.storage.get(PALETTE_STORAGE_KEY)).toBe('sand')
    // A shipped palette still fits, and is saved.
    s.setPalette('forest')
    expect(p.storage.get(PALETTE_STORAGE_KEY)).toBe('forest')
    expect(s.getPaletteState()).toEqual({ palette: 'forest', customPalettes: [malm] })
    // Their own again: shown here, while the next load keeps the last one it can find.
    s.setPalette('custom:ab12cd34')
    expect(s.getPaletteState().palette).toBe('custom:ab12cd34')
    expect(p.css()).toBe(cssOf(malm))
    expect(p.storage.get(PALETTE_STORAGE_KEY)).toBe('forest')
  })

  it('lets go of what it held once another tab stores something', async () => {
    const p = page({ [PALETTE_STORAGE_KEY]: 'sand' })
    p.state.full = true
    const s = await store()
    s.changeCustomPalettes(() => [malm], 'custom:ab12cd34')
    p.storage.set(PALETTE_STORAGE_KEY, 'indigo')
    expect(s.getPaletteState()).toEqual({ palette: 'indigo', customPalettes: [] })
  })

  it('keeps the choice in this tab when storage is blocked', async () => {
    const p = page()
    p.state.blocked = true
    const s = await store()
    expect(s.getPaletteState()).toEqual({ palette: 'neutral', customPalettes: [] })
    s.changeCustomPalettes(() => [malm], 'custom:ab12cd34')
    expect(s.getPaletteState()).toEqual({ palette: 'custom:ab12cd34', customPalettes: [malm] })
    expect(p.css()).toBe(cssOf(malm))
  })
})

describe('following storage on every page', () => {
  const fresh = async () => {
    vi.resetModules()
    return (await import('@/lib/theme/palette-page')).followStoredPalette
  }
  const follow = async () => (await fresh())()

  it('puts a shipped palette on the page, and the default for anything else', async () => {
    const p = page({ [PALETTE_STORAGE_KEY]: 'forest' })
    await follow()
    expect(p.dataset.palette).toBe('forest')
    const q = page({ [PALETTE_STORAGE_KEY]: 'sepia' })
    await follow()
    expect(q.dataset.palette).toBe('neutral')
    const r = page()
    r.state.blocked = true
    await follow()
    expect(r.dataset.palette).toBe('neutral')
  })

  it('draws a palette a person made from its two colours again', async () => {
    const p = page({ [PALETTE_STORAGE_KEY]: 'custom:ab12cd34', [CUSTOM_PALETTES_STORAGE_KEY]: JSON.stringify([malm]) })
    await follow()
    expect(p.dataset.palette).toBe('custom')
    expect(p.css()).toBe(cssOf(malm))
  })

  it("keeps the no-flash script's copy up while the store loads, also when <html> lost its attributes", async () => {
    const p = page({ [PALETTE_STORAGE_KEY]: 'custom:ab12cd34', [CUSTOM_PALETTES_STORAGE_KEY]: JSON.stringify([malm]) })
    p.putStyle('the copy')
    const followStoredPalette = await fresh()
    const done = followStoredPalette()
    expect(p.dataset.palette).toBe('custom')
    expect(p.css()).toBe('the copy')
    await done
    expect(p.css()).toBe(cssOf(malm))
  })

  it('keeps that copy when the store cannot be loaded', async () => {
    const p = page({ [PALETTE_STORAGE_KEY]: 'custom:ab12cd34', [CUSTOM_PALETTES_STORAGE_KEY]: JSON.stringify([malm]) })
    p.putStyle('the copy')
    vi.doMock('@/lib/theme/palette-store', () => {
      throw new Error('the file is gone')
    })
    try {
      await follow()
      expect(p.dataset.palette).toBe('custom')
      expect(p.css()).toBe('the copy')
    } finally {
      vi.doUnmock('@/lib/theme/palette-store')
    }
  })

  it('takes the CSS away when a shipped palette was chosen in another tab', async () => {
    const p = page({ [PALETTE_STORAGE_KEY]: 'sand' })
    p.putStyle('the copy')
    p.dataset.palette = 'custom'
    await follow()
    expect(p.dataset.palette).toBe('sand')
    expect(p.css()).toBeNull()
  })
})
