import http from 'node:http'
import { describe, expect, it } from 'vitest'

describe('the unit project and the network', () => {
  it('refuses a connection to another machine, whatever asks for it, and names the host', async () => {
    await expect(fetch('https://example.com/')).rejects.toMatchObject({
      cause: { message: expect.stringContaining('example.com') },
    })
    expect(() => http.get('http://example.com/')).toThrow('example.com')
  })

  it('lets a test reach a server it starts itself', async () => {
    const server = http.createServer((_request, response) => response.end('ok'))
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const { port } = server.address() as { port: number }
      expect(await (await fetch(`http://127.0.0.1:${port}/`)).text()).toBe('ok')
    } finally {
      server.close()
    }
  })
})
