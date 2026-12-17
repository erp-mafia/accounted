import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CustomPalette } from '@/lib/theme/custom-palette'
import { lookWith, type AccountLook, type LookChange } from '@/lib/theme/look-record'

const malm: CustomPalette = { id: 'malm', name: 'Studio Malm', main: '#1B6F8A', background: '#FBF4EE', at: 1 }
const norr: CustomPalette = { id: 'norr', name: 'Byrå Norr', main: '#7A3E9D', background: '#F4F7FB', at: 2 }
const onAccount = ({ id: _id, ...palette }: CustomPalette) => palette
const ANNA = 'a'.repeat(16)
const BO = 'b'.repeat(16)

/** The accounts, saving a change as the route does. `session` is who is signed in. */
function server(looks: Record<string, AccountLook> = {}) {
  const state = {
    looks,
    session: ANNA,
    online: true,
    status: 200,
    /** The save lands, its answer never comes. */
    answers: true,
    saves: [] as LookChange[],
    hold: null as Promise<void> | null,
    /** A change made on another device. */
    change: (patch: Omit<LookChange, 'id' | 'owner'>, owner = ANNA) => {
      state.looks[owner] = lookWith(state.looks[owner], { ...patch, owner, id: `thephone:${++changes}` }, clock++)
    },
  }
  let clock = 1000
  let changes = 0
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init: { body: string }) => {
    const { look } = JSON.parse(init.body) as { look: LookChange }
    if (!state.online) throw new TypeError('Failed to fetch')
    if (state.status !== 200) return { ok: false, status: state.status }
    if (look.owner !== state.session) return { ok: false, status: 409 }
    state.saves.push(look)
    state.looks[look.owner] = lookWith(state.looks[look.owner], look, clock++)
    const answer = structuredClone(state.looks[look.owner])
    await state.hold
    if (!state.answers) throw new TypeError('The network connection was lost')
    return { ok: true, status: 200, json: async () => ({ data: { ui_state: { look: answer } } }) }
  }))
  return state
}

/** A browser: its storage outlives a page load. */
function browser(stored: Record<string, string> = {}) {
  const storage = new Map(Object.entries(stored))
  /** `full`: only what is no longer than before still fits. */
  const room = { full: false }
  /** A page load, for the person signed in, with the look the server sends; `settled` false stops before the two are brought together. */
  async function load(srv: ReturnType<typeof server>, { look, settled = true }: { look?: AccountLook | null; settled?: boolean } = {}) {
    vi.resetModules()
    // As on a page without https, which self-hosted installs on a local network are: no crypto.randomUUID.
    vi.stubGlobal('crypto', {})
    vi.stubGlobal('window', {
      localStorage: {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => {
          if (room.full && value.length > (storage.get(key)?.length ?? 0)) throw new Error('QuotaExceededError')
          storage.set(key, value)
        },
        removeItem: (key: string) => void storage.delete(key),
      },
      dispatchEvent: () => true,
    })
    vi.stubGlobal('document', {
      documentElement: { dataset: {} },
      getElementById: () => null,
      createElement: () => ({ id: '', textContent: '', remove: () => {} }),
      head: { appendChild: () => {} },
    })
    const client = await import('@/lib/theme/account-look')
    const { getPaletteState } = await import('@/lib/theme/palette-store')
    const { lookIsCurrent } = await import('@/lib/theme/look-check')
    const account = { owner: srv.session, look: look === undefined ? structuredClone(srv.looks[srv.session] ?? null) : look }
    const page = {
      ...client,
      account,
      current: () => lookIsCurrent({ owner: srv.session, look: srv.looks[srv.session] ?? null }),
      shown: () => ({ palette: getPaletteState().palette, names: getPaletteState().customPalettes.map((p) => p.name) }),
    }
    if (settled && !lookIsCurrent(account)) {
      void client.settleLook(account)
      await vi.advanceTimersByTimeAsync(0)
    }
    return page
  }
  /** What clearBrowserStorage does: what is not on its list goes. */
  const signOut = () => {
    for (const key of [...storage.keys()]) if (!key.startsWith('accounted-')) storage.delete(key)
  }
  return { storage, room, load, signOut }
}

const settle = () => vi.advanceTimersByTimeAsync(1000)
const names = (look?: AccountLook) => Object.values(look?.palettes ?? {}).map((p) => p.name).sort()

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('saving on the account', () => {
  it('saves a choice once, however many tiles were stepped through', async () => {
    const srv = server()
    const tab = await browser().load(srv)
    for (const p of ['indigo', 'forest', 'sand'] as const) tab.choosePalette(p)
    await settle()
    expect(srv.saves).toHaveLength(1)
    expect(srv.looks[ANNA]).toMatchObject({ palette: 'sand' })
    expect(tab.current()).toBe(true)
  })

  it('saves a palette at once, and only what changed', async () => {
    const srv = server()
    const tab = await browser().load(srv)
    tab.changePalettes(() => [malm], 'custom:malm')
    await vi.advanceTimersByTimeAsync(0)
    tab.changePalettes((now) => [...now, norr])
    await vi.advanceTimersByTimeAsync(0)
    tab.changePalettes((now) => now.filter((p) => p.id !== 'malm'))
    await settle()
    expect(srv.saves.map(({ palette, palettes }) => ({ palette, palettes }))).toEqual([
      { palette: 'custom:malm', palettes: { malm: onAccount(malm) } },
      { palette: undefined, palettes: { norr: onAccount(norr) } },
      { palette: undefined, palettes: { malm: null } },
    ])
    // The chosen palette is gone, on every device: the default shows.
    expect(tab.shown()).toEqual({ palette: 'neutral', names: ['Byrå Norr'] })
    expect((await browser().load(srv)).shown()).toEqual({ palette: 'neutral', names: ['Byrå Norr'] })
  })

  it('removing the palette shown here leaves what another device chose meanwhile', async () => {
    const srv = server()
    const computer = await browser().load(srv)
    computer.changePalettes(() => [malm], 'custom:malm')
    await settle()
    srv.change({ palette: 'forest' })
    computer.changePalettes(() => [])
    await settle()
    expect(srv.looks[ANNA]).toMatchObject({ palette: 'forest', palettes: {} })
    expect(computer.shown()).toEqual({ palette: 'forest', names: [] })
  })

  it('an edit of the palette shown here keeps it chosen, though another device chose another meanwhile', async () => {
    const srv = server()
    const computer = await browser().load(srv)
    computer.changePalettes(() => [malm], 'custom:malm')
    await settle()
    srv.change({ palette: 'forest' })
    computer.changePalettes((now) => now.map((p) => ({ ...p, name: 'Malmö' })), 'custom:malm')
    await settle()
    expect(computer.shown()).toEqual({ palette: 'custom:malm', names: ['Malmö'] })
    expect(srv.looks[ANNA]).toMatchObject({ palette: 'custom:malm' })
  })

  it('puts an undone palette back where it was', async () => {
    const srv = server()
    const tab = await browser().load(srv)
    tab.changePalettes(() => [malm, norr])
    tab.changePalettes((now) => now.filter((p) => p.id !== 'malm'))
    tab.changePalettes((now) => [...now, malm])
    await settle()
    expect(tab.shown().names).toEqual(['Studio Malm', 'Byrå Norr'])
    expect(names(srv.looks[ANNA])).toEqual(['Byrå Norr', 'Studio Malm'])
  })

  it('keeps a change made while another is being saved', async () => {
    const srv = server()
    let answer = () => {}
    srv.hold = new Promise((resolve) => { answer = resolve })
    const tab = await browser().load(srv)
    tab.changePalettes(() => [malm], 'custom:malm')
    await vi.advanceTimersByTimeAsync(0)
    tab.choosePalette('forest')
    srv.hold = null
    answer()
    await settle()
    expect(tab.shown()).toEqual({ palette: 'forest', names: ['Studio Malm'] })
    expect(srv.looks[ANNA]).toMatchObject({ palette: 'forest', palettes: { malm: onAccount(malm) } })
  })
})

describe('two devices', () => {
  it('never lose each other a palette, also from a page that has been open all day', async () => {
    const srv = server()
    const computer = await browser().load(srv)
    computer.changePalettes(() => [malm], 'custom:malm')
    await settle()
    srv.change({ palettes: { norr: onAccount(norr) } })
    computer.choosePalette('forest')
    await settle()
    expect(names(srv.looks[ANNA])).toEqual(['Byrå Norr', 'Studio Malm'])
    expect(computer.shown()).toEqual({ palette: 'forest', names: ['Studio Malm', 'Byrå Norr'] })
  })

  it('show the same look: a new one takes it, and a later change on its next load', async () => {
    const srv = server()
    srv.change({ palette: 'custom:malm', palettes: { malm: onAccount(malm) } })
    const phone = browser()
    expect((await phone.load(srv)).shown()).toEqual({ palette: 'custom:malm', names: ['Studio Malm'] })
    srv.change({ palette: 'sand', palettes: { malm: null } })
    const tab = await phone.load(srv)
    expect(tab.shown()).toEqual({ palette: 'sand', names: [] })
    expect(tab.current()).toBe(true)
    expect(srv.saves).toEqual([])
  })

  it('a page with an older look than this browser shows changes nothing', async () => {
    const srv = server()
    srv.change({ palette: 'indigo' })
    const older = structuredClone(srv.looks[ANNA])
    const computer = browser()
    const first = await computer.load(srv)
    first.choosePalette('forest')
    await settle()
    const second = await computer.load(srv, { look: older })
    expect(second.shown().palette).toBe('forest')
    expect(second.current()).toBe(true)
  })

  it('a save whose answer never came is not made again over what the other device did since', async () => {
    const srv = server()
    const phone = browser()
    const tab = await phone.load(srv)
    srv.answers = false
    tab.changePalettes(() => [malm], 'custom:malm')
    await settle()
    srv.answers = true
    srv.change({ palettes: { malm: { ...onAccount(malm), name: 'Malmö' } } })
    const next = await phone.load(srv)
    await settle()
    expect(names(srv.looks[ANNA])).toEqual(['Malmö'])
    expect(next.shown().names).toEqual(['Malmö'])
  })
})

describe('a save whose answer never came', () => {
  it('is not made again with the next change, over what the other device did since', async () => {
    const srv = server()
    const computer = await browser().load(srv)
    srv.answers = false
    computer.changePalettes(() => [malm], 'custom:malm')
    await settle()
    srv.answers = true
    srv.change({ palette: 'sand', palettes: { malm: null } })
    computer.changePalettes((now) => [...now, norr])
    await settle()
    expect(names(srv.looks[ANNA])).toEqual(['Byrå Norr'])
    expect(computer.shown().names).toEqual(['Byrå Norr'])
  })
})

describe('a save whose answer never came, long after', () => {
  it('is still known, however much another device changed since', async () => {
    const srv = server()
    const phone = browser()
    const tab = await phone.load(srv)
    srv.answers = false
    tab.changePalettes(() => [malm], 'custom:malm')
    await settle()
    srv.answers = true
    for (let i = 0; i < 60; i++) srv.change({ palette: i % 2 ? 'sand' : 'forest', palettes: { malm: null } })
    await phone.load(srv)
    await settle()
    expect(srv.looks[ANNA]).toMatchObject({ palette: 'sand', palettes: {} })
    expect(phone.storage.has('accounted-look-unsaved')).toBe(false)
  })
})

describe('the first time after the look moved to the account', () => {
  const made = { 'accounted-palette': 'custom:malm', 'accounted-custom-palettes': JSON.stringify([{ ...malm, at: undefined }]) }

  it('brings what was made in this browser along', async () => {
    const srv = server()
    const tab = await browser(made).load(srv)
    await settle()
    expect(srv.looks[ANNA]).toMatchObject({ palette: 'custom:malm', palettes: { malm: { name: 'Studio Malm', main: '#1B6F8A' } } })
    expect(tab.shown()).toEqual({ palette: 'custom:malm', names: ['Studio Malm'] })
    expect(tab.current()).toBe(true)
  })

  it("adds a second browser's palettes, and takes the account's choice", async () => {
    const srv = server()
    srv.change({ palette: 'forest', palettes: { norr: onAccount(norr) } })
    const tab = await browser(made).load(srv)
    await settle()
    expect(names(srv.looks[ANNA])).toEqual(['Byrå Norr', 'Studio Malm'])
    expect(tab.shown().palette).toBe('forest')
  })

  it('brings them along too when something is picked at once', async () => {
    const srv = server()
    const tab = await browser(made).load(srv, { settled: false })
    void tab.settleLook(tab.account)
    tab.choosePalette('sand')
    await settle()
    expect(names(srv.looks[ANNA])).toEqual(['Studio Malm'])
    expect(tab.shown()).toEqual({ palette: 'sand', names: ['Studio Malm'] })
  })

  it('does not take the default for a choice, so a second browser can still bring one', async () => {
    const srv = server()
    await browser({ 'accounted-custom-palettes': made['accounted-custom-palettes'] }).load(srv)
    await settle()
    expect(names(srv.looks[ANNA])).toEqual(['Studio Malm'])
    expect(srv.looks[ANNA].palette).toBeUndefined()
    const tab = await browser({ 'accounted-palette': 'forest' }).load(srv)
    await settle()
    expect(tab.shown()).toEqual({ palette: 'forest', names: ['Studio Malm'] })
  })

  it('keeps an old choice when the account has palettes but no choice', async () => {
    const srv = server()
    srv.change({ palettes: { norr: onAccount(norr) } })
    const tab = await browser({ 'accounted-palette': 'forest' }).load(srv)
    await settle()
    expect(tab.shown()).toEqual({ palette: 'forest', names: ['Byrå Norr'] })
    expect(srv.looks[ANNA]).toMatchObject({ palette: 'forest' })
  })

  it("a look that could not be read changes nothing here, and is nobody else's", async () => {
    const srv = server()
    srv.change({ palettes: { norr: onAccount(norr) } })
    srv.online = false
    const shared = browser(made)
    const tab = await shared.load(srv, { settled: false })
    void tab.settleLook({ owner: ANNA, look: undefined })
    await settle()
    expect(tab.shown()).toEqual({ palette: 'custom:malm', names: ['Studio Malm'] })
    shared.signOut()
    Object.assign(srv, { online: true, session: BO })
    expect((await shared.load(srv)).shown()).toEqual({ palette: 'neutral', names: [] })
    await settle()
    expect(srv.looks[BO]).toBeUndefined()
    srv.session = ANNA
    const anna = await shared.load(srv)
    await settle()
    expect(anna.shown()).toEqual({ palette: 'custom:malm', names: ['Studio Malm', 'Byrå Norr'] })
  })

  it('asks nothing of someone who never chose a look', async () => {
    const srv = server()
    const tab = await browser().load(srv)
    await settle()
    expect(srv.saves).toEqual([])
    expect(tab.current()).toBe(true)
  })
})

describe('a browser two people use', () => {
  it('shows each their own look, and saves nothing of one for the other', async () => {
    const srv = server()
    const shared = browser()
    let tab = await shared.load(srv)
    tab.changePalettes(() => [malm], 'custom:malm')
    await settle()
    shared.signOut()
    srv.session = BO
    tab = await shared.load(srv)
    await settle()
    expect(tab.shown()).toEqual({ palette: 'neutral', names: [] })
    // Again, as a second page does: the default was never a choice of theirs.
    await shared.load(srv)
    await settle()
    expect(srv.looks[BO]).toBeUndefined()
    srv.session = ANNA
    expect((await shared.load(srv)).shown()).toEqual({ palette: 'custom:malm', names: ['Studio Malm'] })
  })

  it.each([['while it was being saved', { answers: false }], ['offline', { online: false }]])(
    "keeps a palette made %s before a sign-out for its owner, also when they had no look yet",
    async (_when, trouble) => {
      const srv = server()
      const shared = browser()
      const tab = await shared.load(srv)
      Object.assign(srv, trouble)
      tab.changePalettes(() => [malm], 'custom:malm')
      await settle()
      shared.signOut()
      Object.assign(srv, { online: true, answers: true, session: BO })
      const bo = await shared.load(srv)
      bo.choosePalette('indigo')
      await settle()
      expect(bo.shown()).toEqual({ palette: 'indigo', names: [] })
      expect(srv.looks[BO]).toMatchObject({ palette: 'indigo', palettes: {} })
      srv.session = ANNA
      const anna = await shared.load(srv)
      await settle()
      expect(anna.shown()).toEqual({ palette: 'custom:malm', names: ['Studio Malm'] })
      expect(names(srv.looks[ANNA])).toEqual(['Studio Malm'])
      expect(shared.storage.has('accounted-look-unsaved')).toBe(false)
    },
  )

  it("a tab left open from the last person saves nothing on the next one's account", async () => {
    const srv = server()
    const left = await browser().load(srv)
    srv.session = BO
    left.changePalettes(() => [malm], 'custom:malm')
    await settle()
    expect(srv.looks[BO]).toBeUndefined()
  })
})

describe('when something is in the way', () => {
  it('waits out a failing server, but lets go of a change it will never take', async () => {
    const srv = server()
    const computer = browser()
    const tab = await computer.load(srv)
    srv.status = 500
    tab.choosePalette('forest')
    await settle()
    expect(computer.storage.has('accounted-look-unsaved')).toBe(true)
    srv.status = 400
    tab.choosePalette('sand')
    await settle()
    expect(computer.storage.has('accounted-look-unsaved')).toBe(false)
    expect(tab.shown().palette).toBe('sand')
  })

  it('saves a change that storage has no room for, also with an older one waiting there', async () => {
    const srv = server()
    const computer = browser()
    const tab = await computer.load(srv)
    srv.online = false
    tab.choosePalette('forest')
    await settle()
    computer.room.full = true
    srv.online = true
    tab.changePalettes(() => [malm], 'custom:malm')
    await settle()
    expect(srv.looks[ANNA]).toMatchObject({ palette: 'custom:malm', palettes: { malm: onAccount(malm) } })
    expect(tab.shown()).toEqual({ palette: 'custom:malm', names: ['Studio Malm'] })
  })

  it('takes a look again on the next load when storage had no room for it', async () => {
    const srv = server()
    const computer = browser()
    await computer.load(srv)
    computer.room.full = true
    srv.change({ palette: 'custom:malm', palettes: { malm: onAccount(malm) } })
    let tab = await computer.load(srv)
    expect(tab.shown()).toEqual({ palette: 'custom:malm', names: ['Studio Malm'] })
    expect(tab.current()).toBe(false)
    computer.room.full = false
    tab = await computer.load(srv)
    expect(tab.shown()).toEqual({ palette: 'custom:malm', names: ['Studio Malm'] })
    expect(tab.current()).toBe(true)
  })

  it('drops what is not a palette from a stored look', async () => {
    const srv = server({ [ANNA]: { rev: 5, palette: 'custom:evil', palettes: { evil: { ...onAccount(malm), main: 'url(x)' }, malm: onAccount(malm) } } })
    expect((await browser().load(srv)).shown()).toEqual({ palette: 'neutral', names: ['Studio Malm'] })
  })

  it('changes only this browser on a page without an account', async () => {
    const srv = server()
    const tab = await browser().load(srv, { settled: false })
    tab.choosePalette('forest')
    await settle()
    expect(tab.shown().palette).toBe('forest')
    expect(srv.saves).toEqual([])
  })
})
