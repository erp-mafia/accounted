/**
 * Setting a first password and turning on two-step verification each leave
 * Säkerhet for a page of their own and come back when done, the password that
 * two-step verification asks for first included. They come back to Säkerhet,
 * where the result shows, not to Ditt konto, which held these rows before
 * Säkerhet became a page.
 */
import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

describe('the way back to Säkerhet', () => {
  const source = fs.readFileSync(path.resolve(__dirname, '../SecuritySettings.tsx'), 'utf8')

  it('is Säkerhet, for the password and for two-step verification', () => {
    expect(source.match(/\/settings\/[a-z-]+/g)).toEqual(['/settings/security', '/settings/security'])
  })

  it('goes with the person through the password two-step verification asks for first', () => {
    expect(source).toContain('router.push(`/account/set-password?returnTo=${encodeURIComponent(ENROLL_HREF)}`)')
    expect(source.match(/\/mfa\/enroll/g)).toHaveLength(1)
  })
})
