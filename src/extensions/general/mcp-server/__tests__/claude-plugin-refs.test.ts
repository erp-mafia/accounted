import { describe, expect, it } from 'vitest'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { workflowSkills } from '../skills'
import { dataResources, findCompanyScopedResource } from '../resources'
import { toCanonicalToolName } from '../tool-namespace'
import { AUTH_MODE_QUERY_PARAM, AUTH_MODE_REQUIRED, isEagerAuthRequested } from '../auth-mode'
import { tools } from '../server'
import { discoverAtoms } from '@/scripts/lib/atom-discovery'

const COMPANY_PREFIX = 'Accounted://company/{company_id}/'

/**
 * The Claude Code plugin (packages/claude-plugin/) ships thin wrapper skills whose value
 * is that every slug, resource URI, and tool name they mention resolves against
 * this MCP server. A rename on the server side must fail here, not in a user's
 * chat session.
 */

const repoRoot = join(__dirname, '..', '..', '..', '..', '..')
const skillsDir = join(repoRoot, 'packages', 'claude-plugin', 'skills')
const commandsDir = join(repoRoot, 'packages', 'claude-plugin', 'commands')

function readPluginSkills(): { file: string; body: string }[] {
  return readdirSync(skillsDir).map((dir) => {
    const file = join(skillsDir, dir, 'SKILL.md')
    return { file: `${dir}/SKILL.md`, body: readFileSync(file, 'utf8') }
  })
}

// Slash commands (commands/*.md) reference the same server surface as the
// skills and get the same guard; /accounted:setup is the install-time entry
// (issue #1814) that hands off to the onboarding skill.
function readPluginCommands(): { file: string; body: string }[] {
  return readdirSync(commandsDir)
    .filter((f) => f.endsWith('.md'))
    .map((f) => ({ file: `commands/${f}`, body: readFileSync(join(commandsDir, f), 'utf8') }))
}

const pluginSkills = [...readPluginSkills(), ...readPluginCommands()]

describe('claude-plugin wrapper references', () => {
  it('ships the nine skills and the setup and use commands', () => {
    expect(pluginSkills.map((s) => s.file).sort()).toEqual([
      'bookkeep/SKILL.md',
      'check/SKILL.md',
      'clients/SKILL.md',
      'commands/setup.md',
      'commands/use.md',
      'month-close/SKILL.md',
      'payroll/SKILL.md',
      'start-company/SKILL.md',
      'start/SKILL.md',
      'vat/SKILL.md',
      'year-end/SKILL.md',
    ])
  })

  it('every accounted_load_skill slug resolves to a workflow skill or a registry atom', async () => {
    const workflowSlugs = new Set(workflowSkills.map((s) => s.slug))
    const atomIds = new Set((await discoverAtoms(repoRoot)).map((a) => a.id))
    for (const { file, body } of pluginSkills) {
      for (const [, slug] of body.matchAll(/accounted_load_skill\("([^"]+)"\)/g)) {
        const known = workflowSlugs.has(slug) || atomIds.has(slug)
        expect(known, `${file} references unknown skill slug "${slug}"`).toBe(true)
      }
    }
  })

  it('every Accounted:// resource URI exists on the server', () => {
    const uris = new Set(dataResources.map((r) => r.uri))
    for (const { file, body } of pluginSkills) {
      for (const [uri] of body.matchAll(/Accounted:\/\/[a-z{}_/-]+/g)) {
        // The company-scoped form (crm#1637): a data resource under one company.
        const known = uri.startsWith(COMPANY_PREFIX)
          ? uri === COMPANY_PREFIX ||
            findCompanyScopedResource(uri.replace('{company_id}', '00000000-0000-4000-8000-000000000000')) !== null
          : uris.has(uri)
        expect(known, `${file} references unknown resource "${uri}"`).toBe(true)
      }
    }
  })

  it('every accounted_* tool name resolves to a canonical server tool', () => {
    // The registry, not server.ts's text: tools also come from their own
    // files (formation-tools.ts, question-tools.ts, arkiv-tools.ts, ...).
    const toolNames = new Set(tools.map((t) => t.name))
    for (const { file, body } of pluginSkills) {
      for (const [tool] of body.matchAll(/accounted_[a-z_]+/g)) {
        const canonicalTool = toCanonicalToolName(tool)
        expect(toolNames.has(canonicalTool), `${file} references unknown tool "${tool}"`).toBe(true)
      }
    }
  })

  it('is one plugin under three manifests: same name and version, same MCP server, every marketplace pointing at this folder', () => {
    const pluginDir = join(repoRoot, 'packages', 'claude-plugin')
    const json = (...parts: string[]) => JSON.parse(readFileSync(join(...parts), 'utf8'))
    const claude = json(pluginDir, '.claude-plugin', 'plugin.json')
    for (const manifest of [json(pluginDir, 'plugin.json'), json(pluginDir, '.cursor-plugin', 'plugin.json')]) {
      expect(manifest.name).toBe(claude.name)
      expect(manifest.version).toBe(claude.version)
    }
    expect(json(pluginDir, 'mcp.json').mcpServers.accounted.url).toBe(json(pluginDir, '.mcp.json').mcpServers.accounted.url)
    expect(json(repoRoot, '.claude-plugin', 'marketplace.json').plugins[0].source.path).toBe('packages/claude-plugin')
    expect(json(repoRoot, '.agents', 'plugins', 'marketplace.json').plugins[0].source.path).toBe('./packages/claude-plugin')
    expect(json(repoRoot, '.cursor-plugin', 'marketplace.json').plugins[0].source).toBe('packages/claude-plugin')
  })

  // claude.ai installs the plugin's server as a connector and probes it
  // without credentials: a 200 on that probe makes it "No sign-in required",
  // and that connector never opens the sign-in, so no connection is ever
  // made. Only the eager URL answers the probe with the 401 challenge.
  it('bundles the eager-auth URL, so a host that probes the server sees that it needs a sign-in', () => {
    const pluginDir = join(repoRoot, 'packages', 'claude-plugin')
    for (const file of ['.mcp.json', 'mcp.json']) {
      const url = JSON.parse(readFileSync(join(pluginDir, file), 'utf8')).mcpServers.accounted.url as string
      expect(isEagerAuthRequested(new Request(url)), `${file} must carry ${AUTH_MODE_QUERY_PARAM}=${AUTH_MODE_REQUIRED}`).toBe(true)
      expect(new URL(url).searchParams.get('tool_namespace'), `${file} must keep tool_namespace=accounted`).toBe('accounted')
    }
  })
})
