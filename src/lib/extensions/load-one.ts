import { EXTENSION_LOADERS } from './_generated/extension-loaders'
import type { Extension } from './types'
import { validateEnvironment } from '@/lib/validate-environment'
// What every server entry gets before its first line (a fork's branding
// override, the PostHog sink): extension code runs in this module's graph, as
// it runs in lib/init's when that is what loaded it.
import '@/lib/server-baseline'

/**
 * One enabled extension, without lib/init and the others. Imported by
 * instrumentation.ts alone, which registers it as the process's extension
 * loader (lib/initialized.ts); `npm run check:guards` (static-init-import)
 * keeps it out of every other entry's graph.
 */
export async function loadOneExtension(id: string): Promise<Extension | undefined> {
  validateEnvironment()
  return Object.hasOwn(EXTENSION_LOADERS, id) ? EXTENSION_LOADERS[id]() : undefined
}
