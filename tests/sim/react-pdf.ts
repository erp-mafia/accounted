/**
 * The build runs under the react-server condition, which lib/init needs, and
 * there `react` resolves to React's server build. @react-pdf/renderer's
 * reconciler reads the client build's internals, so under the server build
 * the simulated company rendered no PDF at all: no copy for the board to sign,
 * no archived invoice. This sends react-pdf's own imports of React to the
 * client build; every other module keeps the server build. Registered before
 * anything loads react-pdf.
 */
import nodeModule from 'node:module'

interface Resolved {
  url: string
}
type Resolve = (
  specifier: string,
  context: { parentURL?: string; conditions: string[] },
  nextResolve: (specifier: string, context: { parentURL?: string; conditions: string[] }) => Resolved,
) => Resolved

// @types/node 20 does not know registerHooks (Node 22.15 and later).
const { registerHooks } = nodeModule as unknown as { registerHooks?: (hooks: { resolve: Resolve }) => unknown }

/** React's client build for a module react-pdf resolved to its server build, else what was resolved. */
export function clientReactFor(parentURL: string | undefined, resolved: Resolved): Resolved {
  if (!parentURL?.includes('/@react-pdf/') || !/\/node_modules\/react\/[^/]*react-server\.js$/.test(resolved.url)) return resolved
  return { ...resolved, url: resolved.url.replace(/\/react\.react-server\.js$/, '/index.js').replace(/\.react-server\.js$/, '.js') }
}

export function letReactPdfRender(): void {
  // Without the hook the build would go on and render no PDF: stop and say why.
  if (typeof registerHooks !== 'function') throw new Error(`The simulated company needs Node 22.15 or later (module.registerHooks); this is Node ${process.versions.node}.`)
  registerHooks({ resolve: (specifier, context, nextResolve) => clientReactFor(context.parentURL, nextResolve(specifier, context)) })
}
