import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { renderToString } from 'react-dom/server'

/**
 * Whether the company settings read is asked again after it fails. The hook
 * runs once through a server render to hand over what it gives SWR (key,
 * fetcher, options); the fetcher then reads through a real supabase-js client
 * whose transport answers what PostgREST answers.
 */

const swrCalls = vi.hoisted(() => [] as unknown[][])
const transport = vi.hoisted(() => ({ answer: (): Promise<Response> => Promise.reject(new Error('no answer set')) }))

vi.mock('swr', () => ({
  default: (...args: unknown[]) => {
    swrCalls.push(args)
    return { data: undefined, error: undefined, isLoading: true, mutate: async () => undefined }
  },
}))
vi.mock('@/contexts/CompanyContext', () => ({ useCompany: () => ({ company: { id: 'company-1' } }) }))
vi.mock('@/lib/supabase/client', async () => {
  const { createClient } = await import('@supabase/supabase-js')
  const client = createClient('http://127.0.0.1:54321', 'anon-key', { global: { fetch: () => transport.answer() } })
  return { createClient: () => client }
})

import { useCompanySettings } from '../useSettings'

/** PostgREST's own answers (postgrest 12.2.3 over the migrated schema), recorded. */
function postgrest(status: number, body: Record<string, unknown> | unknown[]) {
  return () => Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json; charset=utf-8' } }))
}
const SIGNED_OUT = postgrest(401, { code: '42501', details: null, hint: null, message: 'permission denied for function user_company_ids' })
const TOKEN_REFUSED = postgrest(401, { code: 'PGRST301', details: null, hint: null, message: 'JWSError JWSInvalidSignature' })
const STATEMENT_TIMEOUT = postgrest(500, { code: '57014', details: null, hint: null, message: 'canceling statement due to statement timeout' })
const NETWORK_DOWN = () => Promise.reject(new TypeError('fetch failed'))

type Fetcher = (key: unknown) => Promise<unknown>
type Options = { shouldRetryOnError?: boolean | ((failure: unknown) => boolean) } | undefined

function hookCall(): { key: unknown; fetcher: Fetcher; options: Options } {
  swrCalls.length = 0
  renderToString(createElement(function Probe() {
    useCompanySettings()
    return null
  }))
  const [key, fetcher, options] = swrCalls[0] as [unknown, Fetcher, Options]
  return { key, fetcher, options }
}

/** SWR 2's rule: retried when shouldRetryOnError is true (its default) or a function that says so. */
async function retriedAfter(answer: () => Promise<Response>): Promise<boolean> {
  transport.answer = answer
  const { key, fetcher, options } = hookCall()
  const failure = await fetcher(key).then(
    () => { throw new Error('the read did not fail') },
    (error: unknown) => error,
  )
  const rule = options?.shouldRetryOnError ?? true
  return rule === true || (typeof rule === 'function' && rule(failure))
}

describe('company settings read: what SWR asks again', () => {
  beforeEach(() => {
    swrCalls.length = 0
  })

  it('reads the active company\'s row', async () => {
    transport.answer = postgrest(200, [{ company_id: 'company-1', vat_registered: true }])
    const { key, fetcher } = hookCall()
    expect(key).toEqual(['company_settings', 'company-1'])
    await expect(fetcher(key)).resolves.toEqual({ company_id: 'company-1', vat_registered: true })
  })

  it('does not ask again when a signed-out tab is refused: it stays refused until the user signs in', async () => {
    expect(await retriedAfter(SIGNED_OUT)).toBe(false)
  })

  it('does not ask again when PostgREST refuses the token', async () => {
    expect(await retriedAfter(TOKEN_REFUSED)).toBe(false)
  })

  it('still asks again after a server failure', async () => {
    expect(await retriedAfter(STATEMENT_TIMEOUT)).toBe(true)
  })

  it('still asks again after a network failure', async () => {
    vi.useFakeTimers()
    try {
      // supabase-js tries a failed GET three more times (after 1, 2 and 4 s) before it answers.
      const retried = retriedAfter(NETWORK_DOWN)
      await vi.advanceTimersByTimeAsync(7_000)
      expect(await retried).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })
})
