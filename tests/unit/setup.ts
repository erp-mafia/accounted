import net from 'node:net'
import { vi } from 'vitest'
import { registerInitLoader } from '@/lib/initialized'

// No unit test reaches the network: two read the live exchange rate, and timed
// out whenever Riksbanken made the CI runner wait. A connection to any other
// machine is refused at once, so the test that tries it stubs the call; a
// server a test starts itself is on this one. This file runs before every test
// file of a worker, and wraps the method once.
type Connect = typeof net.Socket.prototype.connect
const connect: Connect & { localOnly?: true } = net.Socket.prototype.connect
if (!connect.localOnly) {
  const localOnly = function (this: net.Socket, ...args: unknown[]) {
    // (options) or (port, host); net.connect() hands either over as one array.
    const [target, second] = (Array.isArray(args[0]) ? args[0] : args) as [unknown, unknown]
    const host = typeof target === 'object' ? (target as { host?: unknown } | null)?.host : second
    if (typeof host === 'string' && !['localhost', '127.0.0.1', '::1'].includes(host)) {
      throw new Error(`No unit test reaches the network, and this one tried ${host}: stub the call (tests/unit/setup.ts)`)
    }
    return Reflect.apply(connect, this, args)
  }
  net.Socket.prototype.connect = Object.assign(localOnly as Connect, { localOnly: true as const })
}

// lib/init wires the core event handlers (event_log, webhooks, supplier
// invoices) and loads every enabled extension. Under Next.js
// instrumentation.ts registers the loader that eventBus.emit() and the
// registry getters wait for (lib/initialized.ts); here the setup registers the
// same loader, so a unit test behaves as the app does. lib/init itself is
// stubbed for every unit test, so a test sees only what it registers itself:
// putting the real handlers behind each test's own mocks would break them. A
// test of the real wiring overrides this with its own vi.mock('@/lib/init', ...).
vi.mock('@/lib/init', () => ({ ensureInitialized: vi.fn() }))
registerInitLoader(() => import('@/lib/init').then((m) => m.ensureInitialized()))

// The package start gate (lib/modules/package-gate.ts) reads the company's
// package switch on every start door (a new invoice, salary run, asset, ...).
// A unit test models a company with every package on, which is every company
// without a profile or a switch: the gate answers "on" without a read, so a
// route test's queued Supabase answers are not consumed by it. A test of the
// gate's own read uses vi.importActual; a test of a door's refusal sets
// vi.mocked(packageStartRefusal).mockResolvedValueOnce(...).
vi.mock('@/lib/modules/package-gate', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/modules/package-gate')>()
  return { ...actual, packageStartRefusal: vi.fn(async () => null) }
})

// The permission shadow (lib/permissions/shadow.ts) runs beside every door's
// checks and writes a disagreement to permission_shadow_log after the
// response. Its only I/O lives in shadow-writer.ts, stubbed here so no door
// test reaches a database through it; a test of the shadow asserts on these
// mocks, and a test of the writer itself uses vi.importActual.
vi.mock('@/lib/permissions/shadow-writer', () => ({
  insertShadowRow: vi.fn(async () => {}),
}))

// The recipient-domain check (lib/email/recipient-domain.ts) asks DNS whether
// an address's domain takes mail, from the invoice send staging and its
// route. No unit test reaches the network: the check answers "unknown" (no
// warning) unless a test sets vi.mocked(checkRecipientDomain); a test of the
// check itself uses vi.importActual.
vi.mock('@/lib/email/recipient-domain', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/email/recipient-domain')>()
  return {
    ...actual,
    checkRecipientDomain: vi.fn(async (domain: string) => ({ domain, status: 'unknown' as const })),
  }
})
