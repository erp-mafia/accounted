import { afterEach, describe, expect, it, vi } from 'vitest'
import { LAST_SETTINGS_STORAGE_KEY, readLastSettingsPath, settingsPathToRemember, writeLastSettingsPath } from '../last-settings'

describe('settingsPathToRemember', () => {
  it('keeps a top-level settings page without its query', () => {
    expect(settingsPathToRemember('/settings/tax', '')).toBe('/settings/tax')
    expect(settingsPathToRemember('/settings/fiscal-years', '?tab=x')).toBe('/settings/fiscal-years')
  })

  it('leaves out byrå scope, deeper paths and pages outside settings', () => {
    expect(settingsPathToRemember('/settings/team', '?ctx=byra')).toBeNull()
    expect(settingsPathToRemember('/settings', '')).toBeNull()
    expect(settingsPathToRemember('/settings/tax/extra', '')).toBeNull()
    expect(settingsPathToRemember('/invoices', '')).toBeNull()
  })
})

describe('the stored page', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  function stubStorage(store: Map<string, string>, blocked = false) {
    vi.stubGlobal('window', {
      localStorage: {
        getItem: (key: string) => {
          if (blocked) throw new Error('blocked')
          return store.get(key) ?? null
        },
        setItem: (key: string, value: string) => {
          if (blocked) throw new Error('blocked')
          store.set(key, value)
        },
      },
    })
  }

  it('reads back what was written', () => {
    const store = new Map<string, string>()
    stubStorage(store)
    writeLastSettingsPath('/settings/attest')
    expect(store.get(LAST_SETTINGS_STORAGE_KEY)).toBe('/settings/attest')
    expect(readLastSettingsPath()).toBe('/settings/attest')
  })

  it('ignores a stored value that is not a settings page, and a browser that blocks storage', () => {
    const store = new Map([[LAST_SETTINGS_STORAGE_KEY, 'https://elsewhere.example/settings/tax']])
    stubStorage(store)
    expect(readLastSettingsPath()).toBeNull()
    stubStorage(new Map(), true)
    expect(readLastSettingsPath()).toBeNull()
    expect(() => writeLastSettingsPath('/settings/tax')).not.toThrow()
  })
})
