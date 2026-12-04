/**
 * Every staged title written with the stagedTitle tag has its message in
 * both catalogues, and the Swedish one says exactly what the code stores
 * (../staged-title.ts).
 *
 * The code is read as source: each stagedTitle('key')`...` gives its key and
 * its template (the literal's text, {0}, {1}, ... where its values go). The
 * test fails when
 *   - one key is written with two different templates,
 *   - sv.json's pending.titles.<key> is not that template (the queue would
 *     show Swedish that differs from the stored title),
 *   - en.json lacks the key, names other values, or reads as Swedish,
 *   - a catalogue keeps a key no code writes any more.
 */
import fs from 'node:fs'
import path from 'node:path'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'
import { createTranslator } from 'next-intl'
import sv from '@/messages/sv.json'
import en from '@/messages/en.json'

const SRC = path.resolve(__dirname, '../../..')

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '__tests__') continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) sourceFiles(full, out)
    else if (/\.tsx?$/.test(entry.name) && !entry.name.endsWith('.d.ts')) out.push(full)
  }
  return out
}

/** The ICU template of a tagged literal: its text with {n} for each value, apostrophes doubled. */
function templateOf(node: ts.TemplateLiteral): string {
  const parts = ts.isNoSubstitutionTemplateLiteral(node) ? [node.text] : [node.head.text, ...node.templateSpans.map((span) => span.literal.text)]
  return parts.map((part) => part.replace(/'/g, "''")).reduce((acc, part, i) => (i === 0 ? part : `${acc}{${i - 1}}${part}`), '')
}

interface Written {
  template: string
  where: string
  staticText: string
}

function writtenTitles(): { titles: Map<string, Written[]>; nonLiteralKeys: string[] } {
  const titles = new Map<string, Written[]>()
  const nonLiteralKeys: string[] = []
  for (const file of sourceFiles(SRC)) {
    const text = fs.readFileSync(file, 'utf8')
    if (!text.includes('stagedTitle(')) continue
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
    const visit = (node: ts.Node) => {
      if (
        ts.isTaggedTemplateExpression(node) &&
        ts.isCallExpression(node.tag) &&
        ts.isIdentifier(node.tag.expression) &&
        node.tag.expression.text === 'stagedTitle'
      ) {
        const where = `${path.relative(SRC, file)}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`
        const key = node.tag.arguments[0]
        if (!key || !ts.isStringLiteral(key)) {
          nonLiteralKeys.push(where)
        } else {
          const staticText = ts.isNoSubstitutionTemplateLiteral(node.template)
            ? node.template.text
            : [node.template.head.text, ...node.template.templateSpans.map((span) => span.literal.text)].join('')
          const list = titles.get(key.text) ?? []
          list.push({ template: templateOf(node.template), where, staticText })
          titles.set(key.text, list)
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
  }
  return { titles, nonLiteralKeys }
}

const { titles, nonLiteralKeys } = writtenTitles()
const svTitles = (sv as unknown as { pending: { titles: Record<string, string> } }).pending.titles
const enTitles = (en as unknown as { pending: { titles: Record<string, string> } }).pending.titles
const placeholders = (template: string) => [...new Set([...template.matchAll(/\{(\d+)\}/g)].map((m) => m[1]))].sort()

describe('staged titles in the catalogues', () => {
  it('finds the titles the staging paths write', () => {
    expect(titles.size).toBeGreaterThan(400)
    expect(titles.has('create_customer')).toBe(true)
  })

  it('names every key as a string literal, so it can be checked', () => {
    expect(nonLiteralKeys).toEqual([])
  })

  it('writes each key with one template', () => {
    const twice = [...titles].filter(([, list]) => new Set(list.map((w) => w.template)).size > 1)
    expect(twice.map(([key, list]) => `${key}: ${list.map((w) => `${w.template} (${w.where})`).join(' | ')}`)).toEqual([])
  })

  it('writes no ICU syntax of its own in a template', () => {
    const special = [...titles].flatMap(([key, list]) => list.filter((w) => /[{}<>]/.test(w.staticText)).map((w) => `${key} (${w.where})`))
    expect(special).toEqual([])
  })

  it('has sv.json say exactly what the code stores', () => {
    const differs = [...titles]
      .filter(([key, list]) => svTitles[key] !== list[0].template)
      .map(([key, list]) => `${key}: code "${list[0].template}" (${list[0].where}), sv.json "${svTitles[key]}"`)
    expect(differs).toEqual([])
  })

  it('has en.json say it in English with the same values', () => {
    const wrong = [...titles].flatMap(([key, list]) => {
      const english = enTitles[key]
      if (typeof english !== 'string') return [`${key}: missing in en.json`]
      if (placeholders(english).join() !== placeholders(list[0].template).join()) return [`${key}: values differ: "${english}"`]
      if (/[åäöÅÄÖ]/.test(english)) return [`${key}: reads as Swedish: "${english}"`]
      return []
    })
    expect(wrong).toEqual([])
  })

  it('keeps no key that no code writes', () => {
    expect(Object.keys(svTitles).filter((key) => !titles.has(key))).toEqual([])
    expect(Object.keys(enTitles).filter((key) => !titles.has(key))).toEqual([])
  })

  it('formats every message in both languages', () => {
    for (const [locale, messages] of [['sv', sv], ['en', en]] as const) {
      const t = createTranslator({ locale, messages, namespace: 'pending.titles', onError: (error) => { throw error } })
      for (const [key, template] of Object.entries(locale === 'sv' ? svTitles : enTitles)) {
        const values = Object.fromEntries(placeholders(template).map((index) => [index, `v${index}`]))
        expect(() => (t as unknown as (k: string, v: Record<string, string>) => string)(key, values), `${locale} ${key}`).not.toThrow()
      }
    }
  })
})
