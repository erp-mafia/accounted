import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import sv from '@/messages/sv.json'

/**
 * The bank worker keeps one login per person. A start refused because another
 * login is still open (a Northmill payment sync, open for up to ten minutes)
 * said "Avanza kunde inte nås", which reads as an outage at the bank.
 */
describe('a bank fetch refused for an open login says so', () => {
  const src = readFileSync(join(process.cwd(), 'src/components/banking/BankFetch.tsx'), 'utf8')

  it('tells an open login (409) apart from an unreachable bank', () => {
    expect(src).not.toContain("throw new Error('start')")
    expect(src.match(/throw new FetchStartRefusal\(startRefusal\(response\)\)/g)).toHaveLength(2)
    expect(src).toMatch(/response\.status === 409 \? 'SESSION_ACTIVE'/)
  })

  it('maps SESSION_ACTIVE to its own message', () => {
    expect(src).toMatch(/error\.code === 'SESSION_ACTIVE' \? 'bank_fetch_session_active'/)
    expect(sv.import.bank_fetch_session_active).toMatch(/öppen/)
  })
})
