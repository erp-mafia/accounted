import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * The expired invitation page and its one way on. The page is a client
 * component without a component test harness, so these read its source, like
 * invite-cookie.test.ts beside it.
 */
const SRC = fs.readFileSync(path.resolve(__dirname, '../page.tsx'), 'utf8')
const HANDLER = SRC.slice(SRC.indexOf('const handleAskForNewLink'), SRC.indexOf('const handleSignOutAndRetry'))

describe('the expired invitation page asks for a new link', () => {
  it('only when the server says the invited person may', () => {
    expect(SRC).toContain('const canAskForNewLink = !gone && !!invite?.expired && !!invite.canAskForNewLink')
    expect(SRC.indexOf(') : canAskForNewLink ? (')).toBeGreaterThan(-1)
    // Before the plain expired card, which keeps "ask the person who invited you".
    expect(SRC.indexOf(') : canAskForNewLink ? (')).toBeLessThan(SRC.indexOf(') : goneCopy ? ('))
  })

  it('sends the old token in the body, never in the address', () => {
    expect(HANDLER).toContain("fetch('/api/team/accept/new-link', {")
    expect(HANDLER).toContain('body: JSON.stringify({ token })')
  })

  it('does not read the answer: it never says whether a mail was sent', () => {
    expect(HANDLER).not.toContain('res.json')
    expect(HANDLER).toContain("setNewLink(res.ok ? 'asked' : 'failed')")
  })
})

describe('an invitation that could not be read', () => {
  it('is not called invalid: a server error and a lost connection offer another try', () => {
    expect(SRC).toMatch(/if \(inviteRes\.status >= 500\) \{\s*setLoadFailed\(true\)/)
    expect(SRC).toMatch(/\} catch \{\s*setLoadFailed\(true\)/)
    expect(SRC.indexOf('{loadFailed ? (')).toBeLessThan(SRC.indexOf(') : error ? ('))
    expect(SRC).toContain("t('load_failed_retry')")
  })
})
