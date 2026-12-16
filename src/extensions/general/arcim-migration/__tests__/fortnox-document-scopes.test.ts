import { describe, it, expect, vi } from 'vitest'

/**
 * The voucher-attachment scopes (Arkivplats + Koppla filer) are part of every
 * Fortnox login the migration starts: the first connect, a renewal of a dead
 * token and the underlag reconnect. A migration then brings the files on the
 * verifikat without a second login. They add no licence the base scopes do
 * not already need (Fortnox developer docs, Scopes: Archive "Any", File
 * Connection "Bokföring or Anläggning or Arkivplats").
 *
 * One set for every login, because the OAuth callback overwrites the
 * consent's tokens in place: a renewal that asked for less would take the
 * files back from a connection that had them.
 */

vi.mock('@/lib/supabase/server', () => ({
  createServiceClient: () => ({ from: vi.fn() }),
  createServiceClientNoCookies: () => ({ from: vi.fn() }),
}))

vi.mock('@/lib/providers/oauth-config', () => ({
  getOAuthConfig: () => ({
    clientId: 'client-id',
    clientSecret: 'client-secret',
    redirectUri: 'https://accounted.example.test/callback',
  }),
}))

import {
  fortnoxConsentScopes,
  FORTNOX_DOCUMENT_SCOPES,
} from '@/lib/providers/fortnox/oauth'
import { getAuthUrl } from '../lib/provider-client'

const scopesOf = (url: string) =>
  new URL(url).searchParams.get('scope')?.split(' ') ?? []

describe('Fortnox document scopes ride on every migration login', () => {
  it('puts the attachment scopes in the consent', () => {
    expect(fortnoxConsentScopes()).toContain('archive')
    expect(fortnoxConsentScopes()).toContain('connectfile')
  })

  it('names both attachment scopes, so the portal registration has a source of truth', () => {
    expect(FORTNOX_DOCUMENT_SCOPES).toEqual(['archive', 'connectfile'])
  })

  it('builds the connect URL with the base and the attachment scopes', async () => {
    const { url } = await getAuthUrl('fortnox', 'state-1', 'https://cb.test')

    expect(scopesOf(url)).toEqual(fortnoxConsentScopes())
    expect(scopesOf(url)).toContain('bookkeeping')
    expect(scopesOf(url)).toContain('archive')
    expect(scopesOf(url)).toContain('connectfile')
  })
})
