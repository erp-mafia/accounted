/**
 * The way to BankID and back for a return sent from the INK2 and INK3 pages:
 * what was pressed goes on after the login, once, for the same year, and an
 * address alone never sends anything.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { bankIdReturn, leaveForBankId, takeKeptAction } from '../income-tax-bankid'

const PAGE = '/reports/ink2-declaration'
let store: Map<string, string>
let visited: string | null

beforeEach(() => {
  store = new Map()
  visited = null
  const location = {
    pathname: PAGE,
    search: '?period=2025&skv_error=x&skv_connected=true',
    hash: '',
    set href(url: string) {
      visited = url
    },
  }
  vi.stubGlobal('window', {
    location,
    sessionStorage: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => void store.set(key, value),
      removeItem: (key: string) => void store.delete(key),
    },
  })
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('leaving for BankID', () => {
  it("goes to Skatteverket's login and back to this page, without an earlier login's answer", () => {
    leaveForBankId('fy-2025', 'send')
    expect(visited).toBe(`/api/extensions/ext/skatteverket/authorize?return_to=${encodeURIComponent(`${PAGE}?period=2025`)}`)
  })

  it('keeps what was pressed in the tab, never in the address', () => {
    leaveForBankId('fy-2025', 'send')
    expect(visited).not.toContain('send')
    expect(takeKeptAction('fy-2025')).toBe('send')
  })

  it('goes on with nothing after a login where nothing was pressed, whatever an earlier visit kept', () => {
    leaveForBankId('fy-2025', 'send')
    leaveForBankId('fy-2025', null)
    expect(visited).toBe(`/api/extensions/ext/skatteverket/authorize?return_to=${encodeURIComponent(`${PAGE}?period=2025`)}`)
    expect(takeKeptAction('fy-2025')).toBeNull()
  })
})

describe('going on after the login', () => {
  it('goes on once', () => {
    leaveForBankId('fy-2025', 'check')
    expect(takeKeptAction('fy-2025')).toBe('check')
    expect(takeKeptAction('fy-2025')).toBeNull()
  })

  it('goes on with nothing for another year, or long after', () => {
    leaveForBankId('fy-2025', 'send')
    expect(takeKeptAction('fy-2024')).toBeNull()
    // Taken even when it does not apply: an old press never sends later.
    expect(takeKeptAction('fy-2025')).toBeNull()

    leaveForBankId('fy-2025', 'send')
    expect(takeKeptAction('fy-2025', Date.now() + 16 * 60 * 1000)).toBeNull()
  })

  it('goes on with nothing it cannot read', () => {
    store.set('income-tax-after-bankid', '{not json')
    expect(takeKeptAction('fy-2025')).toBeNull()
    store.set('income-tax-after-bankid', JSON.stringify({ periodId: 'fy-2025', action: 'delete', at: Date.now() }))
    expect(takeKeptAction('fy-2025')).toBeNull()
  })
})

describe('how the person came back', () => {
  it('reads the callback\'s answer, the error first', () => {
    expect(bankIdReturn('?skv_connected=true')).toEqual({ connected: true, error: null })
    expect(bankIdReturn('?skv_error=Avbruten&skv_connected=true')).toEqual({ connected: false, error: 'Avbruten' })
    expect(bankIdReturn('?period=2025')).toBeNull()
  })
})
