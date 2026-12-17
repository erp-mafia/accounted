import http from 'node:http'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { authenticated, Refusal, validateOwner } from './policy.mjs'
import { CONNECTORS } from './connectors.mjs'
import { sessionParty } from './northmill-payment-session.mjs'

async function readJson(req, max = 4096) {
  const parts = []; let size = 0
  for await (const part of req) {
    size += part.length
    if (size > max) throw new Refusal('BODY_TOO_LARGE', 413)
    parts.push(part)
  }
  try { return JSON.parse(Buffer.concat(parts).toString() || '{}') }
  catch { throw new Refusal('INVALID_JSON') }
}
/**
 * Dev diagnosis (BANK_FETCH_DEBUG_DIR, never set in production): a private copy of each fetched
 * statement, so what a bank returned can be inspected after the session closed.
 */
async function keepDebugCopy(bank, file) {
  const dir = process.env.BANK_FETCH_DEBUG_DIR
  if (!dir || !file) return
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  await writeFile(join(dir, `${bank}-${stamp}.${CONNECTORS[bank]?.fileType ?? 'csv'}`), file, { mode: 0o600 })
    .catch(error => console.warn('Debug copy failed', { code: error?.code }))
}

/** Dev only: what the account listing saw (labels and a screenshot), to tune it to the bank's page. */
async function keepDebugListing(bank, browser, labels) {
  const dir = process.env.BANK_FETCH_DEBUG_DIR
  if (!dir) return
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  await writeFile(join(dir, `${bank}-accounts-${stamp}.json`), JSON.stringify(labels, null, 1), { mode: 0o600 }).catch(() => {})
  const png = await browser.page?.screenshot({ type: 'png', fullPage: true, timeout: 5000 }).catch(() => null)
  if (png) await writeFile(join(dir, `${bank}-accounts-${stamp}.png`), png, { mode: 0o600 }).catch(() => {})
}

/** A statement file is ready: keep it, with what it says about the account and the balance. */
async function fileReady(active, file) {
  active.file = file
  if (typeof active.browser.statementAccount === 'function') active.statementAccount = active.browser.statementAccount(file)
  active.balance = active.browser.balance ?? null
  // Which account the balance is for: the one asked for, else the one the statement names.
  active.balanceAccount = active.browser.accountNumber ?? active.statementAccount?.number ?? null
  // The bank's own document for each new row (Avanza's notor), while the login is still open.
  if (typeof active.browser.collectDocuments === 'function') {
    active.documents = await active.browser.collectDocuments().catch(error => { console.warn('Bank documents not read', { code: error?.code || error?.name }); return [] })
  }
  active.state = 'ready'
  await keepDebugCopy(active.bank, file)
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
      if (req.url === '/sessions' && req.method === 'DELETE') { await sessions.removeAll(owner); return json({ ok: true }) }
      if (req.url === '/sessions' && req.method === 'POST') {
        // Up to 20 payments for one BankID.
        const body = await readJson(req, 32_768)
        if (typeof body.organizationNumber !== 'string' || !/^\d{10}$/.test(body.organizationNumber)) throw new Refusal('COMPANY_NUMBER_REQUIRED')
        const bank = body.bank === undefined ? 'northmill' : body.bank
        const connector = typeof bank === 'string' && Object.hasOwn(CONNECTORS, bank) ? CONNECTORS[bank] : null
        if (!connector) throw new Refusal('UNKNOWN_BANK')
        const { organizationNumber: _org, bank: _bank, ...rest } = body
        const options = connector.parseOptions(rest)
        if (bank === 'northmill-payment' && sessionParty(options).companyId !== owner.split(':')[0]) throw new Refusal('COMPANY_MISMATCH')
        return json(await sessions.create(owner, body.organizationNumber, bank, options), 201)
      }
      const match = /^\/sessions\/([0-9a-f-]{36})(?:\/(screen|file|action|payment|statements|details|receipts|documents))?$/.exec(req.url)
      if (!match) throw new Refusal('NOT_FOUND', 404)
      const [, id, resource] = match
      if (!resource && req.method === 'DELETE') { await sessions.remove(id, owner); return json({ ok: true }) }
      if (resource === 'payment' && req.method === 'POST') {
        const body = await readJson(req)
        const kept = ['poll', 'state'].includes(body?.operation) && typeof body.orderId === 'string' ? sessions.result(id, owner, body.orderId) : null
        if (kept) return json(kept)
        return json(await sessions.use(id, owner, active => {
          if (typeof active.browser.payment !== 'function') throw new Refusal('INVALID_PAYMENT_OPERATION')
          return active.browser.payment(body)
        }, { wait: 15000 }))
      }
      const row = sessions.get(id, owner)
      if (!resource && req.method === 'GET') {
        if (['starting', 'failed', 'ready', 'listing', 'choose'].includes(row.state)) return json(sessions.public(row))
        const report = await sessions.use(id, owner, async active => {
          const status = await active.browser.status()
          if (typeof active.browser.autoInspect === 'function' && !active.autoTried && status.state === 'accounts') {
            active.autoTried = true
            active.state = 'exporting'
            return { ...sessions.public(active), actions: [], canExport: false, start: 'inspect' }
          }
          // Banks that can export on their own start once the user is logged in (one attempt),
          // in the background: polls answer 'exporting' at once instead of waiting a minute.
          // Adding an account: list the accounts instead, the person picks which one to export.
          if (active.browser.discoverMode && !active.autoTried && status.state === 'accounts') {
            active.autoTried = true
            active.state = 'listing'
            return { ...sessions.public(active), actions: [], canExport: false, start: 'list' }
          }
          if (typeof active.browser.autoExport === 'function' && !active.autoTried && status.state === 'accounts') {
            active.autoTried = true
            active.autoTries = (active.autoTries || 0) + 1
            active.state = 'exporting'
            return { ...sessions.public(active), actions: [], canExport: false, start: true }
          }
          return { ...sessions.public(active), ...status, ...(active.autoError ? { error: active.autoError } : {}) }
        })
        if (report.start === 'inspect') {
          delete report.start
          void sessions.use(id, owner, async active => {
            try { await active.browser.autoInspect(); active.state = 'accounts' }
            catch (error) {
              active.state = 'failed'; active.error = error instanceof Refusal ? error.code : 'BANK_LAYOUT_CHANGED'
              console.warn('Bank payment inspection failed', { code: active.error })
            }
          }).catch(() => { /* Session closed or expired meanwhile. */ })
        } else if (report.start === 'list') {
          delete report.start
          void sessions.use(id, owner, async active => {
            try {
              const choices = await active.browser.listAccounts()
              await keepDebugListing(active.bank, active.browser, { choices, actions: [...active.browser.actions.values()].map(a => a.label) })
              if (choices?.length) { active.choices = choices; active.state = 'choose'; return }
            } catch (error) {
              console.warn('Account listing failed', { code: error?.code || error?.name })
              await keepDebugListing(active.bank, active.browser, { error: error?.code || error?.name, actions: [...active.browser.actions.values()].map(a => a.label) })
              if (['NO_ACCOUNTS', 'NO_COMPANY_ACCOUNTS', 'NO_NEW_COMPANY_ACCOUNTS'].includes(error?.code)) active.autoError = error.code
            }
            active.state = 'accounts'
          }).catch(() => { /* Session closed or expired meanwhile. */ })
        } else if (report.start) {
          delete report.start
          void sessions.use(id, owner, async active => {
            try {
              const file = await active.browser.autoExport()
              if (file) { await fileReady(active, file); return }
              // Not logged in after all (a login view between QR and the site): try again on a later
              // poll that sees the logged-in area, a few times at most.
              if (active.autoTries < 3) { active.autoTried = false; active.state = 'login'; return }
            } catch (error) {
              // Refusals (no company rows, layout change) leave the manual buttons in place.
              console.warn('Automatic export failed', { code: error?.code || error?.name })
              if (['COMPANY_MISMATCH', 'ACCOUNT_MISMATCH', 'NO_NEW_ROWS', 'NO_RECEIPTS', 'NO_NEW_RECEIPTS'].includes(error?.code)) active.autoError = error.code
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
      if (resource === 'statements' && req.method === 'GET') {
        if (!row.browser?.statements) throw new Refusal('FILE_NOT_READY', 409)
        return json({ statements: row.browser.statements })
      }
      // The Northmill sync: what each row is and where it went, then the receipts the app asks for.
      if (resource === 'details' && req.method === 'GET') {
        const details = row.browser?.detailsReport?.()
        if (!details) throw new Refusal('FILE_NOT_READY', 409)
        return json(details)
      }
      if (resource === 'receipts' && req.method === 'POST') {
        const body = await readJson(req, 8192)
        return json(await sessions.use(id, owner, active => {
          if (typeof active.browser.receipts !== 'function') throw new Refusal('INVALID_ACTION')
          return active.browser.receipts(body)
        }, { wait: 15_000 }))
      }
      // A fetch bank's own documents for the rows of its statement (Avanza's notor), read before the login closed.
      if (resource === 'documents' && req.method === 'GET') {
        if (!row.file) throw new Refusal('FILE_NOT_READY', 409)
        return json({ documents: row.documents ?? [] })
      }
      if (resource === 'file' && req.method === 'GET') {
        if (!row.file) throw new Refusal('FILE_NOT_READY', 409)
        // Hallon hands over a JSON bundle of receipt PDFs; the banks a CSV statement.
        // A bundle (JSON, e.g. Hallon's receipt PDFs) or a bank's CSV statement.
        if (CONNECTORS[row.bank].fileType === 'json') res.writeHead(200, { 'Content-Type': 'application/json' })
        else res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="${row.bank}.csv"`,
          // The balance the bank showed at export time (Avanza's overview), for the account list.
          ...(Number.isFinite(row.balance) ? { 'X-Bank-Balance': String(row.balance) } : {}),
          ...(row.balance !== null && row.balance !== undefined && /^\d{4,25}$/.test(row.balanceAccount || '') ? { 'X-Bank-Account': row.balanceAccount } : {}) })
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
