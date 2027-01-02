import { loadAllManifests } from '@/scripts/generate-extension-registry'
import type { Extension } from '@/lib/extensions/types'

/**
 * Every extension in this repository, read from the manifests on disk. The
 * generated list (lib/extensions/_generated/extension-list.ts) holds only what
 * extensions.config.json enables, and CI runs the unit tests with none: a
 * guard over extension routes that reads that list checks nothing there.
 * A manifest whose id starts with _ is a template.
 */
export async function loadShippedExtensions(): Promise<Extension[]> {
  const extensions: Extension[] = []
  for (const { id, entryPoint, exportName } of loadAllManifests().values()) {
    if (id.startsWith('_') || !entryPoint || !exportName) continue
    const extension = ((await import(entryPoint)) as Record<string, Extension | undefined>)[exportName]
    if (!extension) throw new Error(`${entryPoint} does not export ${exportName}, which its manifest names`)
    // The registry finds an extension by either (docs/EXTENSIONS.md, `id`).
    if (extension.id !== id) throw new Error(`${entryPoint} is ${extension.id}, and its manifest says ${id}`)
    extensions.push(extension)
  }
  return extensions
}
