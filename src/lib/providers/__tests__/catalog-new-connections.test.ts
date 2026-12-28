import { afterEach, describe, expect, it, vi } from 'vitest'
import { MIGRATION_PROVIDER_IDS, takesNewConnections } from '../catalog'

afterEach(() => vi.unstubAllEnvs())

describe('takesNewConnections', () => {
  it('is every system but Björn Lundén, which gives a new connection nothing to read', () => {
    vi.stubEnv('NEXT_PUBLIC_SELF_HOSTED', '')
    expect(MIGRATION_PROVIDER_IDS.filter((id) => !takesNewConnections(id))).toEqual(['bjornlunden'])
  })

  it('is every system on a self-hosted install, whose registration at Björn Lundén is its own', () => {
    vi.stubEnv('NEXT_PUBLIC_SELF_HOSTED', 'true')
    expect(MIGRATION_PROVIDER_IDS.filter((id) => !takesNewConnections(id))).toEqual([])
  })
})
