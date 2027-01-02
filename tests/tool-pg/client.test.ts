/** The client of the tool-pg suite itself. Needs no stack: nothing is sent. */
import { expect, it } from 'vitest'
import { createToolPgClient } from './client'

it('a read on a connection the test has taken down fails at once: seven seconds of asking again, in test after test, were most of the suite', async () => {
  const asked: string[] = []
  const client = createToolPgClient({
    beforeRequest: async (method) => {
      asked.push(method)
      throw new TypeError('fetch failed')
    },
  })
  const { error } = await client.from('companies').select('id')
  expect(error).toMatchObject({ message: 'TypeError: fetch failed', code: '' })
  expect(asked).toEqual(['GET'])
})
