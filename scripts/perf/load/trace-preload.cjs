/**
 * Preloaded into the load test's `next start` (server.sh) with
 * NODE_OPTIONS="--require <this file>", on the local stack only, never in
 * production. Two switches, both off unless set:
 *
 *   LOAD_UPSTREAM_DELAY_MS  milliseconds added before every call to the
 *                           Supabase URL (PostgREST, GoTrue, storage). A call
 *                           costs about 25 ms in production (one RPC, the
 *                           route wrapper's companyMs p50, December 2026) and
 *                           1 to 3 ms on the local stack, so without it the
 *                           local numbers hide what production pays for every
 *                           round trip a request waits on in sequence.
 *   LOAD_TRACE_FILE         one JSON line per answered request with every
 *                           outbound fetch it made, each with its start offset
 *                           and duration (time to headers), so a slow p99 can
 *                           be split into its round trips and the waits
 *                           between them. Query strings are kept (they say
 *                           which read it was); headers and bodies never are.
 */
'use strict'

const delayMs = Number(process.env.LOAD_UPSTREAM_DELAY_MS || 0)
const traceFile = process.env.LOAD_TRACE_FILE
// Read at the first call: next start loads .env.production.local after this file runs.
let upstream
function upstreamHost() {
  if (upstream === undefined) {
    const url = process.env.NEXT_PUBLIC_SUPABASE_URL
    upstream = url ? new URL(url).host : null
  }
  return upstream
}

if (delayMs > 0 || traceFile) {
  const fs = require('node:fs')
  const http = require('node:http')
  const { AsyncLocalStorage } = require('node:async_hooks')
  const { performance } = require('node:perf_hooks')
  const { setTimeout: sleep } = require('node:timers/promises')

  const als = new AsyncLocalStorage()
  const out = traceFile ? fs.createWriteStream(traceFile, { flags: 'a' }) : null

  if (out) {
    const originalEmit = http.Server.prototype.emit
    http.Server.prototype.emit = function emit(event, req, res) {
      if (event !== 'request') return originalEmit.apply(this, arguments)
      const trace = { t0: performance.now(), calls: [], url: req.url, method: req.method }
      res.once('finish', () => {
        const total = performance.now() - trace.t0
        out.write(
          JSON.stringify({
            method: trace.method,
            url: trace.url,
            status: res.statusCode,
            totalMs: Math.round(total * 10) / 10,
            calls: trace.calls,
          }) + '\n',
        )
      })
      const args = arguments
      return als.run(trace, () => originalEmit.apply(this, args))
    }
  }

  const originalFetch = globalThis.fetch
  globalThis.fetch = async function loadFetch(input, init) {
    let u = null
    try {
      u = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
    } catch {
      u = null
    }
    const isUpstream = u !== null && u.host === upstreamHost()
    const trace = out ? als.getStore() : undefined
    const started = performance.now()
    let call = null
    if (trace) {
      const method = (init && init.method) || (typeof input === 'object' && input && input.method) || 'GET'
      call = { at: Math.round((started - trace.t0) * 10) / 10, ms: -1, target: u ? `${method} ${u.pathname}${u.search}`.slice(0, 400) : 'unparsed' }
      trace.calls.push(call)
    }
    try {
      if (isUpstream && delayMs > 0) await sleep(delayMs)
      const response = await originalFetch(input, init)
      if (call) call.status = response.status
      return response
    } finally {
      if (call) call.ms = Math.round((performance.now() - started) * 10) / 10
    }
  }
}
