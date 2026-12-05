import { test } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { Sessions } from './sessions.mjs'
import { createServer } from './server.mjs'

const token = 'a'.repeat(40)
const owner = '11111111-1111-4111-8111-111111111111:22222222-2222-4222-8222-222222222222'
test('HTTP contract authenticates all resources, scopes sessions and downloads before closing', async () => {
  let closes = 0
  const sessions = new Sessions({ open: async () => ({ status: async () => ({ state: 'accounts' }), screen: async () => Buffer.from('png'),
    action: async input => input.type === 'export' ? Buffer.from('csv') : null, close: async () => { closes++ } }) })
  const server = createServer(sessions, token)
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  const url = `http://127.0.0.1:${server.address().port}`
  const call = (path, method = 'GET', body, headers = {}) => fetch(url + path, { method,
    headers: { Authorization: `Bearer ${token}`, 'X-Session-Owner': owner, ...headers }, body: body ? JSON.stringify(body) : undefined })
  try {
    assert.equal((await fetch(url + '/health')).status, 401)
    assert.equal((await call('/sessions', 'POST', {})).status, 400)
    assert.equal((await call('/sessions', 'POST', { organizationNumber: '5566778899' }, { 'X-Session-Owner': 'bad' })).status, 400)
    const response = await call('/sessions', 'POST', { organizationNumber: '5566778899' })
    assert.equal(response.status, 201)
    const { id } = await response.json()
    await sessions.get(id, owner).opening
    const foreign = { 'X-Session-Owner': owner.replace('11111111', '33333333') }
    for (const resource of ['', '/screen', '/file']) assert.equal((await call(`/sessions/${id}${resource}`, 'GET', undefined, foreign)).status, 404)
    assert.equal((await call(`/sessions/${id}`, 'DELETE', undefined, foreign)).status, 404)
    assert.equal((await call(`/sessions/${id}/file`)).status, 409)
    assert.equal((await (await call(`/sessions/${id}/action`, 'POST', { type: 'export' })).json()).state, 'ready')
    assert.equal(closes, 1)
    assert.equal((await (await call(`/sessions/${id}`)).json()).state, 'ready')
    const file = await call(`/sessions/${id}/file`)
    assert.equal(file.headers.get('cache-control'), 'no-store, private')
    assert.equal(await file.text(), 'csv')
    assert.equal((await call(`/sessions/${id}`, 'DELETE')).status, 200)
    assert.equal((await call(`/sessions/${id}`)).status, 404)
  } finally { await sessions.close(); await new Promise(resolve => server.close(resolve)) }
})

test('a bank that exports by itself starts once after login; same_device hands back only the BankID link', async () => {
  let exports = 0
  const launchUrl = 'bankid:///?autostarttoken=0b8b1c3e-1111-4222-8333-944455556666&redirect=null'
  let state = 'login'
  const sessions = new Sessions({ open: async () => ({
    status: async () => ({ state, actions: [], canExport: false }), screen: async () => Buffer.from('png'),
    sameDevice: async () => launchUrl,
    autoExport: async () => { exports++; return Buffer.from('csv') },
    action: async () => null, close: async () => {},
  }) })
  const server = createServer(sessions, token)
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  const url = `http://127.0.0.1:${server.address().port}`
  const call = (path, method = 'GET', body) => fetch(url + path, { method,
    headers: { Authorization: `Bearer ${token}`, 'X-Session-Owner': owner }, body: body ? JSON.stringify(body) : undefined })
  try {
    assert.equal((await call('/sessions', 'POST', { organizationNumber: '5566778899', bank: 'toString' })).status, 400)
    assert.equal((await call('/sessions', 'POST', { organizationNumber: '5566778899', accountNumber: '1' })).status, 400)
    const { id } = await (await call('/sessions', 'POST', { organizationNumber: '5566778899' })).json()
    await sessions.get(id, owner).opening
    const same = await (await call(`/sessions/${id}/action`, 'POST', { type: 'same_device' })).json()
    assert.equal(same.launchUrl, launchUrl)
    assert.equal((await call(`/sessions/${id}/action`, 'POST', { type: 'same_device', url: 'x' })).status, 400)
    state = 'accounts'
    assert.equal((await (await call(`/sessions/${id}`)).json()).state, 'exporting')
    for (let i = 0; i < 50 && sessions.get(id, owner).state !== 'ready'; i++) await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal((await (await call(`/sessions/${id}`)).json()).state, 'ready')
    assert.equal(exports, 1)
    assert.equal(await (await call(`/sessions/${id}/file`)).text(), 'csv')
  } finally { await sessions.close(); await new Promise(resolve => server.close(resolve)) }
})
