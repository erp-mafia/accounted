import { afterEach, describe, expect, it, vi } from 'vitest'
import { EXTENSION_LOADERS } from '../_generated/extension-loaders'
import { FIRST_PARTY_EXTENSIONS } from '../_generated/extension-list'
import { loadOneExtension } from '../load-one'

describe('loadOneExtension', () => {
  afterEach(() => vi.unstubAllEnvs())

  it('loads each enabled extension, the same object lib/init registers', async () => {
    expect(Object.keys(EXTENSION_LOADERS)).toEqual(FIRST_PARTY_EXTENSIONS.map((extension) => extension.id))
    const alone = await Promise.all(Object.keys(EXTENSION_LOADERS).map(loadOneExtension))
    alone.forEach((extension, i) => expect(extension).toBe(FIRST_PARTY_EXTENSIONS[i]))
  })

  it('answers undefined for an id no enabled extension has, a key of Object included', async () => {
    expect(await loadOneExtension('not-an-extension')).toBeUndefined()
    expect(await loadOneExtension('constructor')).toBeUndefined()
  })

  it('refuses as lib/init does where a setting every installation needs is missing', async () => {
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://db.example')
    vi.stubEnv('CRON_SECRET', '')
    await expect(loadOneExtension('mail')).rejects.toThrow(/Missing required environment variables: .*CRON_SECRET/)
  })
})
