/**
 * A settings path written in code names an entry the settings menu has.
 *
 * settings-menu-paths.test.ts ties the message catalogs' texts to the menu.
 * The same directions are also written straight into code: the structured
 * error catalog, the årsredovisning checks, KU20 and KU31, the Skatteverket
 * client, the WhatsApp bot, the assistant's instructions. They still sent
 * people to Företag (renamed on 2026-11-16), to Fakturering, Skatt and Konto,
 * which no section is called, and to Skatteverket, Bank and WhatsApp as if
 * they had rail entries of their own instead of rows on Kopplingar.
 *
 * This reads every string, template literal and JSX text under src/ outside
 * the tests, and every message of the catalogs, finds each path that starts
 * "Inställningar" (or "Settings") and a separator, and checks it against the assistant's
 * menu trail for every settings page (ui-map.ts, from settings-sections.ts and
 * the rail's labels). A path is valid when it names a page: its group and row
 * (Inställningar → Försäljning och inköp → Fakturor), the row alone (Inställningar →
 * Fakturor), a group and row with the same name once (Inställningar →
 * Bokföring), and a page under Källor after Källor. A group named without one
 * of its pages is a heading, not a place. What follows the page (a field, a
 * tab) is not checked. A renamed or moved page fails here instead of reaching
 * a user as a dead direction, and so does a text that sends people to
 * Kopplingar, the page Källor took over from.
 */
import fs from 'node:fs'
import path from 'node:path'
import ts from 'typescript'
import { describe, it, expect } from 'vitest'
import { loadUiLabels, menuTrail, type UiLabels } from '@/lib/agent/ask/ui-map'
import { gateContext } from '@/lib/agent/ask/__tests__/ui-fixture'
import { LEGAL_DOCUMENTS } from '@/lib/legal/documents'
import { SETTINGS_SECTION_PARENT, visibleSettingsSections } from '@/lib/navigation/settings-sections'

const SRC = path.resolve(__dirname, '..', '..', '..')
const CATALOGS = path.join(SRC, 'messages')
const SEP = String.raw`(?:\s*(?:→|->|›|>|,|:)\s*|\s+(?:och sedan|and then)\s+)`
/** The separators that only ever join menu labels. */
const ARROW = String.raw`\s*(?:→|->|›|>)\s*`
/**
 * A path's next label starts with a capital ("Settings, then Connectors" is a
 * sentence, not a path) or is not literal text, which cannot be checked.
 */
const PATH_HEAD = String.raw`(?<![\p{L}])LABEL${SEP}(?=\p{Lu}|\u0000)`
/** Files worth parsing: they name the settings page at all, since a path may go on in the next literal of a `+` chain. */
const MENTIONS_SETTINGS = /(?<![\p{L}])(?:Inställningar|Settings|Kopplingar)(?![\p{L}])/u
/**
 * Kopplingar named as a place: its capital in the middle of a sentence ("under
 * Kopplingar") or after an arrow. The page left the menu when Källor took over
 * every connection.
 */
const KOPPLINGAR_AS_PLACE = /(?<=\p{Ll} |\(|[→›>] )Kopplingar(?!\p{L})/u
/** The AI client's own menu, in a text about its mail connector. */
const CLIENT_KOPPLINGAR = 'Gmail eller Outlook under Kopplingar'
/** Stands where an interpolation or a non-literal operand was. */
const GAP = '\u0000'

/** Paths in other products' menus that our texts quote: not ours to check. */
const OTHER_PRODUCTS_FIRST_LABEL = new Set([
  'Connectors', // claude.ai and Claude Desktop
  'Exportera data', // Bokio
  'Export', // Lundify
  'Appar och tillägg', // Visma Spiris
  'Apps and extensions', // Visma Spiris
  'Avancerat', // WooCommerce
  'Advanced', // WooCommerce
  'Import/Export', // Fortnox
  'Import och export', // Visma Spiris
  'API Tokens', // Bokio
  'Integrationer', // WINT
  'Integrations', // WINT
  'Accounting', // Pleo
  'Developer', // Claude Desktop
  'Connected Apps', // Gemini
])

/**
 * Files left out. The legal documents carry their own date, and an earlier
 * version of the terms stays as it was agreed (lib/legal/documents.ts): their
 * wording changes with a new date, not here.
 */
const SKIPPED_FILES = new Set([
  // Where suppliers' own portals keep their receipts ("Fakturor under Settings, Billing").
  'lib/receipt-hunt/portal-directory.ts',
  ...Object.values(LEGAL_DOCUMENTS).flatMap((doc) =>
    [doc.path, ...(doc.previousVersionPaths ?? [])].map((p) => `app/(public)${p}/page.tsx`),
  ),
])

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.name === 'node_modules' || entry.name === '__tests__') continue
    if (entry.isDirectory()) sourceFiles(full, out)
    else if (dir === CATALOGS || (/\.tsx?$/.test(entry.name) && !/\.(test|d)\.tsx?$/.test(entry.name))) out.push(full)
  }
  return out
}

/** Every message of a catalog, however deep. */
function messages(node: unknown): string[] {
  return typeof node === 'string' ? [node] : Object.values(node as object).flatMap(messages)
}

/** Every text a reader can be shown: a catalog's messages, string and template literals (a `+` chain as one) and JSX text. */
function texts(file: string, source: string): string[] {
  if (file.endsWith('.json')) return messages(JSON.parse(source))
  const kind = file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, false, kind)
  const out: string[] = []
  const literal = (node: ts.Node): string | null => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text
    if (ts.isTemplateExpression(node)) return node.head.text + node.templateSpans.map((s) => GAP + s.literal.text).join('')
    return null
  }
  const operands = (node: ts.Expression): ts.Expression[] =>
    ts.isParenthesizedExpression(node)
      ? operands(node.expression)
      : ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken
        ? [...operands(node.left), ...operands(node.right)]
        : [node]
  const visit = (node: ts.Node): void => {
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const parts = operands(node)
      if (parts.some((p) => literal(p) !== null)) {
        out.push(parts.map((p) => literal(p) ?? GAP).join(''))
        for (const p of parts) {
          if (ts.isTemplateExpression(p)) p.templateSpans.forEach((s) => visit(s.expression))
          else if (literal(p) === null) visit(p)
        }
        return
      }
    }
    const text = literal(node) ?? (ts.isJsxText(node) ? node.text : null)
    if (text !== null) out.push(text)
    if (ts.isTemplateExpression(node)) node.templateSpans.forEach((s) => visit(s.expression))
    else ts.forEachChild(node, visit)
  }
  visit(sf)
  return out.map((t) => t.replace(/\s+/g, ' '))
}

function escapeRegExp(label: string): string {
  return label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Where the menu shows each settings page: Inställningar, its group, its row, and for a page under a hub the page. */
function settingsTrails(labels: UiLabels): string[][] {
  const routes = [
    ...visibleSettingsSections({ hasCompany: true, byraScope: false, byraRole: null, hasMcpExtension: true }).map((s) => s.href),
    ...Object.keys(SETTINGS_SECTION_PARENT).map((id) => `/settings/${id}`),
  ]
  return routes
    .map((route) => menuTrail(route, { ctx: gateContext(), labels, hasMcpExtension: true }))
    // A page the rail leaves to another area (API och MCP under Agenter) has no path under Inställningar.
    .filter((trail): trail is string[] => trail !== null && trail[0] === labels.nav('settings'))
}

/** One pattern for a text that goes on with any of the labels. */
function startsWithLabel(labels: Iterable<string>, before = ''): RegExp {
  const names = [...new Set(labels)].sort((a, b) => b.length - a.length).map(escapeRegExp)
  return new RegExp(`^${before}(?:${names.join('|')})(?![\\p{L}\\p{N}])`, 'u')
}

/** The ways a text may name each settings page after "Inställningar": with its group, or by its row alone. */
function menuSpellings(trails: string[][]): RegExp[] {
  const spellings = new Set<string>()
  for (const trail of trails) {
    for (const form of [trail.slice(1), trail.slice(2)]) {
      const named = form.filter((label, i) => label !== form[i - 1])
      spellings.add(named.map(escapeRegExp).join(SEP))
    }
  }
  return [...spellings]
    .sort((a, b) => b.length - a.length)
    .map((s) => new RegExp(`^${s}(?![\\p{L}\\p{N}])`, 'u'))
}

describe('settings paths written in texts name an entry the menu has', () => {
  it('every Inställningar and Settings path in the code and the message catalogs', async () => {
    const [sv, en] = await Promise.all([loadUiLabels('sv'), loadUiLabels('en')])
    const heads = [sv, en].map((labels) => {
      const trails = settingsTrails(labels)
      return {
        head: new RegExp(PATH_HEAD.replace('LABEL', labels.nav('settings')), 'gu'),
        spellings: menuSpellings(trails),
        // The groups. One named without a page of its own is a heading over several pages: the row
        // Bokföring matches the first word of the group Bokföring och skatt, which says no page.
        group: startsWithLabel(trails.map((trail) => trail[1])),
        // A menu label right after the matched page, after an arrow (a comma there starts prose:
        // "Fakturor, Bank accounts for ..."): the path went through a group the menu lacks
        // (Inställningar → Bokföring → Räkenskapsår, after Bokföring became Bokföring och skatt).
        menuLabelNext: startsWithLabel(trails.flatMap((trail) => trail.slice(1)), ARROW),
      }
    })
    const otherProducts = startsWithLabel(OTHER_PRODUCTS_FIRST_LABEL)
    const dead: string[] = []
    let checked = 0
    for (const file of sourceFiles(SRC)) {
      const relative = path.relative(SRC, file).split(path.sep).join('/')
      if (SKIPPED_FILES.has(relative)) continue
      const source = fs.readFileSync(file, 'utf8')
      if (!MENTIONS_SETTINGS.test(source)) continue
      for (const text of texts(file, source)) {
        const place = KOPPLINGAR_AS_PLACE.exec(text)
        if (place && !text.includes(CLIENT_KOPPLINGAR)) dead.push(`${relative}: ${text.slice(Math.max(0, place.index - 40), place.index + 30).replaceAll(GAP, '{…}')}`)
        for (const { head, spellings, group, menuLabelNext } of heads) {
          for (const match of text.matchAll(head)) {
            const rest = text.slice(match.index + match[0].length)
            if (otherProducts.test(rest)) continue
            checked++
            // Spellings are longest first: the first that matches is the page the path names.
            const page = spellings.map((spelling) => spelling.exec(rest)?.[0]).find((name) => name !== undefined)
            const heading = group.exec(rest)?.[0] ?? ''
            if (!page || heading.length > page.length || menuLabelNext.test(rest.slice(page.length))) {
              dead.push(`${relative}: ${(match[0] + rest).slice(0, 70).replaceAll(GAP, '{…}')}`)
            }
          }
        }
      }
    }

    expect(dead).toEqual([])
    // The scan reads what it is meant to: a broken walk or parse would pass with nothing checked.
    expect(checked).toBeGreaterThan(100)
  })
})
