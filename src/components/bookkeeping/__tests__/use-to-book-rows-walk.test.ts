import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { renderToString } from 'react-dom/server'

/**
 * What Att bokföra's read asks for and when it has settled, through one
 * server render of the hook with SWR answering from a table: the booking
 * screen opened from Bankrader reads only what decides where a bank row
 * opens (`walkOnly`), Att bokföra itself reads all of it, and `settled` holds
 * only once the rows, the documents, the suggestions and the ledger have
 * answered.
 */

const swr = vi.hoisted(() => ({
  calls: [] as unknown[],
  answers: new Map<string, { data?: unknown; error?: unknown }>(),
}))

vi.mock('swr', () => ({
  default: (key: unknown) => {
    swr.calls.push(key)
    const head = Array.isArray(key) ? key[0] : key
    const answer = typeof head === 'string' ? swr.answers.get(head) : undefined
    return { data: answer?.data, error: answer?.error, mutate: async () => undefined }
  },
  mutate: async () => [],
}))
vi.mock('@/contexts/CompanyContext', () => ({ useCompany: () => ({ company: { id: 'company-1' } }) }))
vi.mock('@/lib/reference-data/hooks', () => ({ useCashAccounts: () => ({ cashAccounts: [], isLoading: false, error: undefined }) }))
vi.mock('@/lib/supabase/client', () => ({ createClient: vi.fn() }))

import { useToBookRows, type ToBookRowsRead } from '../use-to-book-rows'
import { TO_BOOK_CACHE_PREFIX } from '../to-book-cache'

const BANK_ROWS = `${TO_BOOK_CACHE_PREFIX}bank-rows`
const DOCUMENTS = `${TO_BOOK_CACHE_PREFIX}documents`
const SKATTEKONTO = `${TO_BOOK_CACHE_PREFIX}skattekonto`
const SUGGESTIONS = `${TO_BOOK_CACHE_PREFIX}suggestions`
const LEDGER = `${TO_BOOK_CACHE_PREFIX}ledger-explained`
const READY_CHECKS = `${TO_BOOK_CACHE_PREFIX}ready-checks`

// An open row paying an open customer invoice in full: a ready-made match,
// so Att bokföra asks the ready-match checks for it.
const ROW = {
  id: 'tx-inv',
  date: '2026-11-18',
  description: 'Kund AB',
  amount: 5000,
  currency: 'SEK',
  cash_account_id: 'ca-1',
  document_id: null,
  potential_invoice_id: 'inv-1',
}
const SUGGESTED = {
  found: { invoices: new Map([['tx-inv', { number: '1042' }]]) },
  counterparts: {
    invoices: new Map([['inv-1', { id: 'inv-1', number: '1042', counterparty: 'Kund AB', date: '2026-11-01', remaining: 5000, currency: 'SEK' }]]),
    supplierInvoices: new Map(),
    vouchers: new Map(),
  },
}

function answerEverything() {
  swr.answers.clear()
  swr.answers.set(BANK_ROWS, { data: [ROW] })
  swr.answers.set(DOCUMENTS, { data: [] })
  swr.answers.set(SKATTEKONTO, { data: { rows: [], account: '1630' } })
  swr.answers.set(SUGGESTIONS, { data: SUGGESTED })
  swr.answers.set(LEDGER, { data: new Set<string>() })
}

function read(options: Parameters<typeof useToBookRows>[0]): ToBookRowsRead {
  swr.calls.length = 0
  const held: { read?: ToBookRowsRead } = {}
  renderToString(
    createElement(function Probe() {
      held.read = useToBookRows(options)
      return null
    }),
  )
  return held.read as ToBookRowsRead
}

/** The cache keys the hook asked SWR for (a key of null asks for nothing). */
function asked(): string[] {
  return swr.calls.flatMap((key) => {
    const head = Array.isArray(key) ? key[0] : key
    return typeof head === 'string' ? [head] : []
  })
}

const WALK = { cachedOnly: true, walkOnly: true }

describe("what Att bokföra's read asks for", () => {
  beforeEach(answerEverything)

  it('reads everything for Att bokföra and the walk from it, as before', () => {
    read({})
    expect(asked()).toEqual([BANK_ROWS, DOCUMENTS, SKATTEKONTO, SUGGESTIONS, LEDGER, READY_CHECKS])
    read({ cachedOnly: true })
    expect(asked()).toEqual([BANK_ROWS, DOCUMENTS, SKATTEKONTO, SUGGESTIONS, LEDGER, READY_CHECKS])
  })

  it('reads only what decides where a bank row opens for the walk from Bankrader', () => {
    const walk = read(WALK)
    expect(asked()).toEqual([BANK_ROWS, DOCUMENTS, SUGGESTIONS, LEDGER])
    expect(walk.readyMatches).toEqual([])
    expect(walk.readyPending).toBe(false)
  })

  it('reads nothing when switched off', () => {
    read({ enabled: false })
    expect(asked()).toEqual([])
  })
})

describe('when the read has settled', () => {
  beforeEach(answerEverything)

  it('settles once the rows, the documents, the suggestions and the ledger have answered', () => {
    expect(read({}).settled).toBe(true)
    expect(read(WALK).settled).toBe(true)
  })

  it('is not settled while any one of them is out', () => {
    for (const key of [BANK_ROWS, DOCUMENTS, SUGGESTIONS, LEDGER]) {
      answerEverything()
      swr.answers.delete(key)
      expect(read(WALK).settled, key).toBe(false)
      expect(read({}).settled, key).toBe(false)
    }
  })

  it('is not settled after the rows or the documents failed, even with older rows held', () => {
    swr.answers.set(BANK_ROWS, { data: [ROW], error: new Error('HTTP 500') })
    expect(read(WALK).settled).toBe(false)
    answerEverything()
    swr.answers.set(DOCUMENTS, { data: [], error: new Error('HTTP 500') })
    expect(read(WALK).settled).toBe(false)
  })

  it('needs no suggestions when there are no open bank rows', () => {
    swr.answers.set(BANK_ROWS, { data: [] })
    swr.answers.delete(SUGGESTIONS)
    expect(read(WALK).settled).toBe(true)
  })

  it('never settles when switched off', () => {
    expect(read({ enabled: false }).settled).toBe(false)
  })

  it("does not wait for the skattekonto events in the walk from Bankrader, while Att bokföra's list still does", () => {
    swr.answers.delete(SKATTEKONTO)
    const walk = read(WALK)
    expect(walk.settled).toBe(true)
    expect(walk.loading).toBe(false)
    expect(read({}).loading).toBe(true)
  })
})
