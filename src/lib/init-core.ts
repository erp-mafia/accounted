import { setContextFactory } from '@/lib/extensions/registry'
import { createExtensionContext } from '@/lib/extensions/context-factory'
import { subscribeEventConsumers } from '@/lib/events/consumers'
import { EVENT_CONSUMERS } from '@/lib/composition/event-consumers'
import { installEventOutbox } from '@/lib/events/outbox'
import { ensureObservability } from '@/lib/analytics/ensure-observability'
import { globalSingleton } from '@/lib/global-singleton'
import { validateEnvironment } from '@/lib/validate-environment'
// What every server entry gets before its first line (a fork's branding
// override, the PostHog sink): extension code runs in this module's graph,
// which instrumentation.ts loads, not in the graph of the route it serves.
import '@/lib/server-baseline'

// Per process, not per module copy: the bus and the registries this fills are
// process-wide (lib/global-singleton.ts), so a second copy of this module that
// initialised again would subscribe every handler twice.
const initState = globalSingleton('initDone', () => ({ initialized: false, consumersSubscribed: false }))

/**
 * The core half of lib/init: the environment is checked and the core event
 * consumers are on the bus. It is all an event waits for when no extension
 * reacts to it (lib/events/bus.ts), so nothing heavy belongs in this module's
 * static imports: a consumer imports its handler when its first event arrives
 * (lib/composition/event-consumers.ts), and what only a registry's readers
 * need is registered in lib/init.ts.
 * validateEnvironment() runs first, before anything subscribes to the bus, so
 * a failed first init leaves nothing behind and the next caller retries
 * cleanly. Idempotent: safe to call multiple times.
 */
export function ensureCoreInitialized(): void {
  if (initState.initialized) return

  validateEnvironment()
  setContextFactory(createExtensionContext)
  // PostHog Error Tracking, gated on the token; lib/server-baseline.ts calls
  // the same function for the route wrappers and the root layout, so entries
  // get it without this init.
  ensureObservability()
  // The core event consumers (lib/composition/event-consumers.ts), in their
  // dispatch order. Once per process: a retry after a later step failed must
  // not subscribe them twice. Each extension with event handlers joins as one
  // more consumer when lib/init.ts loads the extensions.
  if (!initState.consumersSubscribed) {
    subscribeEventConsumers(EVENT_CONSUMERS)
    initState.consumersSubscribed = true
  }
  // The event outbox writer (lib/events/outbox.ts). The bus calls it only
  // with EVENT_OUTBOX_MODE=shadow; with the mode off it is never called.
  installEventOutbox()

  initState.initialized = true
}
