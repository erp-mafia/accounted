import { describe, expect, it } from 'vitest'
import type { GoTrueAuthSettings } from '@/lib/auth/gotrue-providers'
import { authSettingsForSignIn, isNativeAppSignIn, nextParam } from '../native-app-sign-in'

const authorize = (redirectUri: string) =>
  `/api/mcp-oauth/authorize?response_type=code&redirect_uri=${encodeURIComponent(redirectUri)}&code_challenge=abc&state=s`

const settings: GoTrueAuthSettings = {
  providers: [
    { id: 'google', label: 'Google' },
    { id: 'azure', label: 'Microsoft' },
  ] as unknown as GoTrueAuthSettings['providers'],
  passwordLoginEnabled: true,
  registrationEnabled: true,
  samlEnabled: true,
}

describe('isNativeAppSignIn', () => {
  it('recognises the consent route with a native app callback', () => {
    expect(isNativeAppSignIn(authorize('se.accounted.app:/oauth/callback'))).toBe(true)
    expect(isNativeAppSignIn(authorize('se.example.dashboard://oauth/callback'))).toBe(true)
  })

  it('leaves the web connectors alone', () => {
    expect(isNativeAppSignIn(authorize('https://claude.ai/api/mcp/auth_callback'))).toBe(false)
    expect(isNativeAppSignIn(authorize('http://localhost:3000/callback'))).toBe(false)
  })

  it('needs the consent route: a native-looking redirect elsewhere does not count', () => {
    expect(isNativeAppSignIn('/settings?redirect_uri=se.accounted.app:/oauth/callback')).toBe(false)
    expect(isNativeAppSignIn('/api/mcp-oauth/authorize?response_type=code')).toBe(false)
  })

  it('refuses what the page itself would not follow', () => {
    expect(isNativeAppSignIn(null)).toBe(false)
    expect(isNativeAppSignIn('')).toBe(false)
    expect(isNativeAppSignIn(`https://evil.example${authorize('se.accounted.app:/oauth/callback')}`)).toBe(false)
    expect(isNativeAppSignIn(`//evil.example${authorize('se.accounted.app:/oauth/callback')}`)).toBe(false)
  })
})

describe('authSettingsForSignIn', () => {
  it('drops the social providers on the way to a native app and keeps every other method', () => {
    const forApp = authSettingsForSignIn(settings, authorize('se.accounted.app:/oauth/callback'))
    expect(forApp).toEqual({ ...settings, providers: [] })
  })

  it('returns the settings unchanged for any other sign-in', () => {
    expect(authSettingsForSignIn(settings, '/')).toBe(settings)
    expect(authSettingsForSignIn(settings, authorize('https://claude.ai/api/mcp/auth_callback'))).toBe(settings)
  })
})

describe('nextParam', () => {
  it('reads the first next value', () => {
    expect(nextParam({ next: '/a' })).toBe('/a')
    expect(nextParam({ next: ['/a', '/b'] })).toBe('/a')
    expect(nextParam({})).toBeNull()
  })
})
