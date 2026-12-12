import http from 'node:http'
import { authenticated, Refusal, validateOwner } from './policy.mjs'
import { CONNECTORS } from './connectors.mjs'

async function readJson(req) {
  const parts = []; let size = 0
  for await (const part of req) {
    size += part.length
    if (size > 4096) throw new Refusal('BODY_TOO_LARGE', 413)
    parts.push(part)
  }
  try { return JSON.parse(Buffer.concat(parts).toString() || '{}') }
  catch { throw new Refusal('INVALID_JSON') }
}
/** A file is ready: keep it and close the bank's browser. */
async function fileReady(active, file) {
  active.file = file
  active.state = 'ready'
  await active.browser.close()
}

export function createServer(sessions, token) {
  if (!token || token.length < 32) throw new Error('NORTHMILL_BROWSER_TOKEN must contain at least 32 characters')
  return http.createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store, private')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    const json = (data, status = 200) => {
      res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data))
    }
    try {
      if (!authenticated(req.headers.authorization, token)) throw new Refusal('UNAUTHORIZED', 401)
      if (req.url === '/health' && req.method === 'GET') return json({ ok: true })
      const owner = validateOwner(req.headers['x-session-owner'])
      if (req.url === '/sessions' && req.method === 'POST') {
        const body = await readJson(req)
        if (typeof body.organizationNumber !== 'string' || !/^\d{10}$/.test(body.organizationNumber)) throw new Refusal('COMPANY_NUMBER_REQUIRED')
        const bank = body.bank === undefined ? 'northmill' : body.bank
        const connector = typeof bank === 'string' && Object.hasOwn(CONNECTORS, bank) ? CONNECTORS[bank] : null
        if (!connector) throw new Refusal('UNKNOWN_BANK')
        const { organizationNumber: _org, bank: _bank, ...rest } = body
        const options = connector.parseOptions(rest)
        return json(await sessions.create(owner, body.organizationNumber, bank, options), 201)
      }
      const match = /^\/sessions\/([0-9a-f-]{36})(?:\/(screen|file|action))?$/.exec(req.url)
      if (!match) throw new Refusal('NOT_FOUND', 404)
      const [, id, resource] = match
      if (!resource && req.method === 'DELETE') { await sessions.remove(id, owner); return json({ ok: true }) }
      const row = sessions.get(id, owner)
      if (!resource && req.method === 'GET') {
        if (['starting', 'failed', 'ready'].includes(row.state)) return json(sessions.public(row))
        const report = await sessions.use(id, owner, async active => {
          const status = await active.browser.status()
          // Banks that can export on their own start once the user is logged in (one attempt),
          // in the background: polls answer 'exporting' at once instead of waiting a minute.
          if (typeof active.browser.autoExport === 'function' && !active.autoTried && status.state === 'accounts') {
            active.autoTried = true
            active.state = 'exporting'
            return { ...sessions.public(active), actions: [], canExport: false, start: true }
          }
          return { ...sessions.public(active), ...status, ...(active.autoError ? { error: active.autoError } : {}) }
        })
        if (report.start) {
          delete report.start
          void sessions.use(id, owner, async active => {
            try {
              const file = await active.browser.autoExport()
              if (file) { await fileReady(active, file); return }
            } catch (error) {
              // Refusals (no company rows, layout change) leave the manual buttons in place.
              console.warn('Automatic export failed', { code: error?.code || error?.name })
              if (error?.code === 'COMPANY_MISMATCH') active.autoError = error.code
            }
            active.state = 'accounts'
          }).catch(() => { /* Session closed or expired meanwhile. */ })
        }
        return json(report)
      }
      if (resource === 'screen' && req.method === 'GET') {
        const png = await sessions.use(id, owner, active => active.browser.screen())
        res.writeHead(200, { 'Content-Type': 'image/png' }); return res.end(png)
      }
      if (resource === 'file' && req.method === 'GET') {
        if (!row.file) throw new Refusal('FILE_NOT_READY', 409)
        // A bundle (JSON) or a bank's CSV statement, as the connector delivers it.
        if (CONNECTORS[row.bank].fileType === 'json') res.writeHead(200, { 'Content-Type': 'application/json' })
        else res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="${row.bank}.csv"` })
        return res.end(row.file)
      }
      if (resource === 'action' && req.method === 'POST') {
        const input = await readJson(req)
        if (input?.type === 'same_device') {
          if (Object.keys(input).length !== 1) throw new Refusal('INVALID_ACTION')
          return json(await sessions.use(id, owner, async active => {
            if (typeof active.browser.sameDevice !== 'function') throw new Refusal('INVALID_ACTION')
            const launchUrl = await active.browser.sameDevice()
            return { ...sessions.public(active), ...await active.browser.status(), launchUrl }
          }, { wait: 15_000 }))
        }
        const result = await sessions.use(id, owner, async active => {
          const file = await active.browser.action(input)
          if (file) await fileReady(active, file)
          return { ...sessions.public(active), ...(file ? {} : await active.browser.status()) }
        }, { wait: 15_000 })
        return json(result)
      }
      throw new Refusal('NOT_FOUND', 404)
    } catch (error) {
      // Do not return page text, URLs, tokens or Playwright exceptions.
      json({ error: error instanceof Refusal ? error.code : 'BROWSER_FAILED' }, error instanceof Refusal ? error.status : 502)
    }
  })
}
