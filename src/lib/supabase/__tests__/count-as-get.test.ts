import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { withCountsAsGet } from '@/lib/supabase/count-as-get'
import { createServiceRoleClient } from '@/lib/supabase/service-client'

const REST = 'https://project.supabase.co/rest/v1'

describe('a count against a server', () => {
  const seen: string[] = []
  let connections = 0
  let server: Server
  let url = ''

  beforeAll(async () => {
    server = createServer((request, response) => {
      seen.push(`${request.method} ${request.url}`)
      const missing = request.url?.includes('nothing')
      const refused = request.url?.includes('nope')
      response.writeHead(missing ? 404 : refused ? 400 : 206, { 'content-type': 'application/json', 'content-range': '*/7' })
      response.end(missing || refused ? '{"code":"42703","message":"column does not exist"}' : '[]')
    })
    server.on('connection', () => connections++)
    await new Promise<void>((listening) => server.listen(0, '127.0.0.1', listening))
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })
  beforeEach(() => {
    seen.length = 0
  })
  afterAll(() => {
    server.closeAllConnections()
    server.close()
  })

  it('reads no rows, and leaves its connection to the next query', async () => {
    const supabase = createServiceRoleClient(url, 'service-key')
    for (let i = 0; i < 5; i++) {
      const { count, data, error } = await supabase.from('invoices').select('id', { count: 'exact', head: true }).eq('status', 'sent')
      expect({ count, data, error }).toEqual({ count: 7, data: null, error: null })
      await supabase.from('invoices').select('id')
    }
    expect(seen.filter((request) => request.endsWith('limit=0'))).toEqual(
      Array.from({ length: 5 }, () => 'GET /rest/v1/invoices?select=id&status=eq.sent&limit=0'),
    )
    // Node may open a second for a request right behind another; a HEAD would have cost one each.
    expect(connections).toBeLessThanOrEqual(2)
  })

  it('answers a refusal as a HEAD does: the status, without the text', async () => {
    const supabase = createServiceRoleClient(url, 'service-key')
    const refused = await supabase.from('invoices').select('id', { count: 'exact', head: true }).eq('nope', 1)
    expect(refused).toMatchObject({ count: null, status: 400, error: { message: '' } })
    const missing = await supabase.from('nothing').select('id', { count: 'exact', head: true })
    expect(missing).toMatchObject({ count: null, status: 204, error: null })
  })
})

describe('what withCountsAsGet sends on', () => {
  it('keeps the headers and the signal of the count', async () => {
    const send = vi.fn(async () => new Response('[]', { headers: { 'content-range': '*/3' } }))
    const headers = new Headers({ Prefer: 'count=exact' })
    const { signal } = new AbortController()
    const answer = await withCountsAsGet(send)(`${REST}/invoices?select=id&limit=3`, { method: 'HEAD', headers, signal })
    expect(send).toHaveBeenCalledExactlyOnceWith(`${REST}/invoices?select=id&limit=0`, { method: 'GET', headers, signal })
    expect(answer.headers.get('content-range')).toBe('*/3')
    expect(await answer.text()).toBe('')
  })

  it.each([
    ['a read', `${REST}/invoices?select=id`, { method: 'GET' }],
    ['a page with an offset', `${REST}/invoices?select=id&offset=10&limit=10`, { method: 'HEAD' }],
    ['a single row', `${REST}/invoices?select=id`, { method: 'HEAD', headers: { Accept: 'application/vnd.pgrst.object+json' } }],
    ['a file', 'https://project.supabase.co/storage/v1/object/documents/a.pdf', { method: 'HEAD' }],
    ['another host', '/rest/v1/invoices', { method: 'HEAD' }],
  ])('leaves %s as it is', async (_what, input, init) => {
    const answer = new Response('[]')
    const send = vi.fn(async () => answer)
    expect(await withCountsAsGet(send)(input, init)).toBe(answer)
    expect(send).toHaveBeenCalledExactlyOnceWith(input, init)
  })
})
