import fs from 'node:fs'
import path from 'node:path'
import { describe, it, expect } from 'vitest'
import { generateSectorDefinitions, type Manifest } from '@/scripts/generate-extension-registry'
import { buildGraph } from '@/scripts/perf/client-import-closure.mjs'

/**
 * The workspace map imports each extension's workspace lazily, and that holds
 * only for client code. From a server module the bundler makes everything the
 * map imports part of the page's own JavaScript: the dashboard layout read the
 * map to ask which extensions have a workspace, and every signed-in page then
 * shipped the whole inbox and migration workspaces, 264 kB of its 800 kB
 * (brotli). CI's page budgets do not see it: they build with no extensions.
 */
const SOURCE_ROOT = path.resolve(__dirname, '../../..')
const WORKSPACE_MAP = path.join(SOURCE_ROOT, 'lib/extensions/_generated/workspace-map.tsx')
const ROUTE_FILE_RE = /^(?:page|layout|template|default|loading|error|not-found)\.tsx?$/

interface GraphNode {
  edges: string[]
  client: boolean
}

describe('the workspace map', () => {
  it('is reached by no server module of any page', () => {
    const graph = buildGraph(SOURCE_ROOT) as Map<string, GraphNode>
    expect(graph.has(WORKSPACE_MAP)).toBe(true)

    // Every server module of every page: from the route files, stopping where client code begins.
    const importer = new Map<string, string | null>()
    const queue: string[] = []
    const visit = (file: string, from: string | null) => {
      if (importer.has(file) || graph.get(file)?.client !== false) return
      importer.set(file, from)
      queue.push(file)
    }
    for (const file of graph.keys()) {
      if (file.startsWith(path.join(SOURCE_ROOT, 'app') + path.sep) && ROUTE_FILE_RE.test(path.basename(file))) visit(file, null)
    }
    for (let file = queue.shift(); file; file = queue.shift()) {
      for (const edge of graph.get(file)!.edges) if (!edge.startsWith('bare:')) visit(edge, file)
    }

    const chain: string[] = []
    for (let file: string | null | undefined = importer.has(WORKSPACE_MAP) ? WORKSPACE_MAP : null; file; file = importer.get(file)) {
      chain.unshift(path.relative(SOURCE_ROOT, file))
    }
    expect(chain).toEqual([])
  })

  it('need not be: the generated definitions say which extensions have a workspace', () => {
    const manifest = (id: string) =>
      JSON.parse(fs.readFileSync(path.join(SOURCE_ROOT, 'extensions/general', id, 'manifest.json'), 'utf8')) as Manifest
    const definitions = (id: string) => generateSectorDefinitions([manifest(id)])

    expect(definitions('invoice-inbox')).toContain('"hasWorkspace": true')
    expect(definitions('email')).not.toContain('hasWorkspace')
  })
})
