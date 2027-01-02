import { createLogger } from '@/lib/logger'
import { globalSingleton } from '@/lib/global-singleton'
import type { Extension } from '@/lib/extensions/types'

/**
 * lib/init (the core event handlers, the Peppol transports, the payments
 * provider, the extension context factory and every enabled extension) is
 * loaded by whatever runs the process, never by the code that needs it:
 *
 * - Under Next.js, instrumentation.ts register() registers the loader when
 *   the server boots, and the first caller that waits starts it. It is the
 *   only module in the app that imports lib/init, so no route, page or server
 *   action compiles lib/init and every extension into its own graph
 *   (`npm run check:guards`: static-init-import, lazy-init-reach).
 * - Outside Next.js (a script, the pg-real and tool-pg suites, the unit test
 *   setup) the process registers it at its start with registerInitLoader().
 *
 * Every registry lib/init fills awaits whenInitialized() before answering (the
 * extension registry, the agent tool registry, the email, mail-search, Peppol
 * and payments getters), so none of them can be read before lib/init has
 * filled it. The event bus awaits it before it dispatches an event an
 * extension reacts to, and only whenCoreInitialized() before any other: the
 * core half (lib/init-core.ts) wires the core event handlers and loads no
 * extension.
 *
 * Concurrent callers share one load. A failed load is not cached: the next
 * caller tries again. With no loader registered, both resolve at once without
 * initialising and warn once per process.
 *
 * The state lives on globalThis (lib/global-singleton.ts): instrumentation is
 * an entry of its own, so the copy of this module it registers the loader in
 * is not the copy a route awaits.
 */
export type InitLoader = () => Promise<void>

interface InitStage {
  load: InitLoader | null
  loading: Promise<void> | null
}

const state = globalSingleton(
  'initLoader',
  (): { core: InitStage; full: InitStage; warnedUnregistered: boolean } => ({
    core: { load: null, loading: null },
    full: { load: null, loading: null },
    warnedUnregistered: false,
  }),
)

/** Loads one enabled extension by its id; undefined when none is enabled under it. */
export type ExtensionLoader = (id: string) => Promise<Extension | undefined>

const extensionLoader = globalSingleton(
  'extensionLoader',
  (): { load: ExtensionLoader | null } => ({ load: null }),
)

const log = createLogger('init')

/**
 * Register what loads lib/init in this process. Called once at the process
 * start: by instrumentation.ts under Next.js, and by every script, worker or
 * test suite outside it whose code emits events or reads a registry:
 *
 *   registerInitLoader(() => import('@/lib/init').then((m) => m.ensureInitialized()))
 *
 * instrumentation.ts also says how to load the core half alone. A process that
 * does not loads all of lib/init before its first event.
 *
 * Registering again replaces the loaders and forgets a load in progress.
 */
export function registerInitLoader(load: InitLoader, loadCore: InitLoader | null = null): void {
  state.full = { load, loading: null }
  state.core = { load: loadCore, loading: null }
}

/**
 * Register what loads a single extension in this process, next to the loader
 * of lib/init and for the same reason: the extensions stay out of every
 * route's own graph. instrumentation.ts registers it; a process that does not
 * reads an extension through lib/init, as before.
 */
export function registerExtensionLoader(load: ExtensionLoader): void {
  extensionLoader.load = load
}

/**
 * One enabled extension, loaded without lib/init and without the others; null
 * when this process registered no loader for that. The extension is not
 * registered: its event handlers join the bus when lib/init loads, which an
 * event they react to waits for.
 */
export function loadExtensionAlone(id: string): Promise<Extension | undefined> | null {
  return extensionLoader.load ? extensionLoader.load(id) : null
}

/** Resolves once lib/init has run in this process; see the module comment. */
export function whenInitialized(): Promise<void> {
  return whenLoaded(state.full)
}

/** Resolves once the core half of lib/init has run; see the module comment. */
export function whenCoreInitialized(): Promise<void> {
  return whenLoaded(state.core.load ? state.core : state.full)
}

function whenLoaded(stage: InitStage): Promise<void> {
  const load = stage.load
  if (!load) {
    if (!state.warnedUnregistered) {
      state.warnedUnregistered = true
      log.warn(
        'no init loader registered: events reach no core or extension handler and the registries stay empty. ' +
          'Next.js registers it in instrumentation.ts; a script or worker that emits events or reads a registry ' +
          'calls registerInitLoader() at its start.',
      )
    }
    return Promise.resolve()
  }
  if (!stage.loading) {
    const attempt: Promise<void> = Promise.resolve()
      .then(load)
      .catch((err: unknown) => {
        if (stage.loading === attempt) stage.loading = null
        throw err
      })
    stage.loading = attempt
  }
  return stage.loading
}

/**
 * Start the load without waiting for it: instrumentation.ts calls this at
 * boot, so the first event rarely waits for the extensions and server
 * readiness never does. A failure is logged here; the first event or registry
 * read retries it.
 */
export function startInitializing(): void {
  whenInitialized().catch((err: unknown) => {
    log.error('initialisation at startup failed; the next event or registry read retries it', err)
  })
}
