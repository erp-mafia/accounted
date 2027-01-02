/**
 * The tree rules on small made-up trees: each catches its mistake in shapes
 * other than the one it was written after, and leaves the right way alone.
 */
import { describe, expect, it } from 'vitest'
import { againstBaseline, findAll, loadFile, loadTreeRules, lowerBaseline, validateTreeRule } from '../tree-rules.mjs'

const rules = await loadTreeRules()

/** What `rule` finds in a tree given as { file: text }, as 'file what'. */
function found(rule: string, tree: Record<string, string>): string[] {
  const one = rules.filter((each: { rule: string }) => each.rule === rule)
  expect(one).toHaveLength(1)
  const loaded = new Map(Object.entries(tree).map(([file, text]) => [file, loadFile(one, file, text)]))
  const all: Record<string, { file: string; what: string }[]> = findAll(one, loaded)
  return all[rule].map((each) => `${each.file} ${each.what}`)
}

describe('unwired-export', () => {
  const HOME = 'src/lib/vat/reverse-charge.ts'
  const rule = 'export function reverseChargeWarning(rows: string[]) { return rows.length }'

  it('finds a rule only its own test calls', () => {
    expect(found('unwired-export', { [HOME]: rule, 'src/lib/vat/__tests__/reverse-charge.test.ts': "import { reverseChargeWarning } from '../reverse-charge'" })).toEqual([
      `${HOME} reverseChargeWarning`,
    ])
  })

  it('is not put off by a comment about tests over a rule', () => {
    for (const said of ['Why a row cannot be reverse charge. Exported for tests.', 'Pinned by a test, see __tests__/reverse-charge.test.ts.', 'Tests the rows against the rate.']) {
      expect(found('unwired-export', { [HOME]: `/** ${said} */\n${rule}` })).toEqual([`${HOME} reverseChargeWarning`])
    }
  })

  it('is content once a screen asks it, straight, through a barrel or on demand', () => {
    const asks = (text: string, more = {}) => found('unwired-export', { [HOME]: rule, 'src/app/page.tsx': text, ...more })
    expect(asks("import { reverseChargeWarning } from '@/lib/vat/reverse-charge'")).toEqual([])
    expect(asks("import { reverseChargeWarning as warn } from '@/lib/vat'", { 'src/lib/vat/index.ts': "export * from './reverse-charge'" })).toEqual([])
    expect(asks("const { reverseChargeWarning } = await import('@/lib/vat/reverse-charge')")).toEqual([])
    expect(asks("import * as vat from '@/lib/vat/reverse-charge'\nvat.reverseChargeWarning([])")).toEqual([])
    expect(asks("const vat = require('@/lib/vat/reverse-charge')")).toEqual([])
    expect(asks("new Worker(new URL('../lib/vat/reverse-charge.ts', import.meta.url))")).toEqual([])
  })

  it('does not take a barrel, a type import or a mention in a comment for a use', () => {
    expect(found('unwired-export', { [HOME]: rule, 'src/lib/vat/index.ts': "export { reverseChargeWarning } from './reverse-charge'" })).toEqual([`${HOME} reverseChargeWarning`])
    expect(found('unwired-export', { [HOME]: rule, 'src/app/page.tsx': "import type { reverseChargeWarning } from '@/lib/vat/reverse-charge'" })).toEqual([`${HOME} reverseChargeWarning`])
    expect(found('unwired-export', { [HOME]: rule, 'src/app/page.tsx': "import * as vat from '@/lib/vat/reverse-charge'\nvat.other()" })).toEqual([`${HOME} reverseChargeWarning`])
  })

  it('leaves what its own file uses, what Next.js or a manifest loads, and test hooks', () => {
    expect(found('unwired-export', { [HOME]: `${rule}\nexport const count = reverseChargeWarning([])`, 'src/app/page.tsx': "import { count } from '@/lib/vat/reverse-charge'" })).toEqual([])
    expect(found('unwired-export', { 'src/app/x/page.tsx': 'export default function Page() {}\nexport const dynamic = 1' })).toEqual([])
    expect(found('unwired-export', { 'src/lib/clock.ts': 'export function resetClockForTests() {}' })).toEqual([])
    for (const said of ['Forgets what was read. Used in tests.', 'For tests: forget the clock.', 'Test hook: the clock is module state.', '@internal Reset the clock: for testing only']) {
      expect(found('unwired-export', { 'src/lib/clock.ts': `/** ${said} */\nexport function resetClock() {}` })).toEqual([])
    }
    expect(
      found('unwired-export', {
        'src/extensions/general/bank/manifest.json': '{ "entryPoint": "@/extensions/general/bank", "exportName": "bankExtension" }',
        'src/extensions/general/bank/index.ts': 'export const bankExtension = {}\nexport const other = {}',
      }),
    ).toEqual(['src/extensions/general/bank/index.ts other'])
  })
})

describe('half-read-row', () => {
  const TYPES = { 'src/types/index.ts': 'export interface Customer { id: string; name: string; country: string; vat_number?: string }' }
  const cast = (query: string) =>
    found('half-read-row', { ...TYPES, 'src/lib/x.ts': `import type { Customer } from '@/types'\nexport async function f(db) {\n${query}\n}` })

  it('finds a cast to more columns than the query read', () => {
    expect(cast("const { data } = await db.from('customers').select('id, name').single()\nuse(data as Customer)")).toEqual(['src/lib/x.ts customers as Customer'])
    expect(cast("const { data } = await db.from('customers').select('id, name')\nuse((data ?? []) as unknown as Customer[])")).toEqual(['src/lib/x.ts customers as Customer'])
    expect(cast("const res = await db.from('customers').select('id, name').single()\nuse(res.data as Customer)")).toEqual(['src/lib/x.ts customers as Customer'])
  })

  it('reads a column list and a query kept elsewhere in the file', () => {
    expect(cast("const COLUMNS = 'id, name'\nconst open = () => db.from('customers').select(COLUMNS).eq('open', true)\nconst { data } = await open().limit(5)\nuse(data as Customer[])")).toEqual([
      'src/lib/x.ts customers as Customer',
    ])
  })

  it('leaves whole rows, enough columns, and a cast to what was read', () => {
    expect(cast("const { data } = await db.from('customers').select('*').single()\nuse(data as Customer)")).toEqual([])
    expect(cast("const { data } = await db.from('customers').select('id, name, country, orders(id, total)').single()\nuse(data as Customer)")).toEqual([])
    expect(cast("const { data } = await db.from('customers').select('id').single()\nuse(data as Pick<Customer, 'id'>)")).toEqual([])
  })

  it('knows a column by the name the database gives it back under', () => {
    const TYPE = "type Row = { id: string; country: string }\n"
    const read = (list: string) => found('half-read-row', { 'src/lib/x.ts': `${TYPE}export async function f(db) {\nconst { data } = await db.from('customers').select('${list}').single()\nuse(data as Row)\n}` })
    expect(read('id, meta->address->>country')).toEqual([])
    expect(read('id, country:meta->>land')).toEqual([])
    expect(read('id, country::text')).toEqual([])
    expect(read('id, ...addresses(street, country)')).toEqual([])
    expect(read('id, address:addresses(country)')).toHaveLength(1)
    expect(read('id, meta->>land')).toEqual(['src/lib/x.ts customers as Row'])
  })

  it('leaves a sum of the database and a quoted name, which it cannot work out', () => {
    const read = (list: string, type: string) => found('half-read-row', { 'src/lib/x.ts': `type Row = ${type}\nexport async function f(db) {\nconst { data } = await db.from('rows').select('${list}').single()\nuse(data as Row)\n}` })
    expect(read('id, amount.sum()', '{ id: string; sum: number }')).toEqual([])
    expect(read('id, count()', '{ id: string; count: number }')).toEqual([])
    expect(read('id, "country"', '{ id: string; country: string }')).toEqual([])
  })

  it('takes the row of the same function, not of the one above it', () => {
    expect(
      cast("async function a() { const { data } = await db.from('jobs').select('id'); return data }\nasync function b() { const { data } = await db.from('customers').select('*'); return data as Customer }"),
    ).toEqual([])
  })
})

describe('computed-import', () => {
  const imports = (call: string) => found('computed-import', { 'src/lib/pdf.ts': `const load = async (name: string) => ${call}` })

  it('finds a module the bundler cannot name', () => {
    expect(imports('import(name)')).toHaveLength(1)
    expect(imports('import(/* turbopackIgnore: true */ "pdf-parse")')).toHaveLength(1)
    expect(imports('import(`${name}/index.js`)')).toHaveLength(1)
  })

  it('leaves a named module and a folder of the repo', () => {
    expect(imports('import("pdf-parse")')).toEqual([])
    expect(imports('import(`../messages/${name}.json`)')).toEqual([])
  })
})

describe('download-in-new-tab', () => {
  const ROUTE = { 'src/app/api/reports/[id]/csv/route.ts': "return new Response(csv, { headers: { 'Content-Disposition': 'attachment; filename=x.csv' } })" }
  const opened = (page: string) => found('download-in-new-tab', { ...ROUTE, 'src/app/page.tsx': page })

  it('finds a file to save opened in a tab', () => {
    expect(opened('window.open(`/api/reports/${id}/csv?year=2026`)')).toHaveLength(1)
    expect(opened('const url = `/api/reports/${id}/csv`\nconst a = <a href={url} target="_blank">CSV</a>')).toHaveLength(1)
  })

  it('leaves a link in the page, another address, and a route that can show the file', () => {
    expect(opened('const a = <a href={`/api/reports/${id}/csv`} download>CSV</a>')).toEqual([])
    expect(opened("window.open('https://example.se/api/reports/1/csv')")).toEqual([])
    const shows = { 'src/app/api/reports/[id]/csv/route.ts': "const how = view ? 'inline' : 'attachment'" }
    expect(found('download-in-new-tab', { ...shows, 'src/app/page.tsx': 'window.open(`/api/reports/${id}/csv`)' })).toEqual([])
  })
})

describe('link-token-on-load', () => {
  const page = (body: string) => `export default function Page() {\n  const token = useSearchParams().get('token')\n${body}\n}`

  it('finds a token spent by an effect, also two steps away', () => {
    const effect = "  useEffect(() => { fetch('/api/reset', { method: 'POST', body: JSON.stringify({ token }) }) }, [token])"
    expect(found('link-token-on-load', { 'src/app/reset/page.tsx': page(effect) })).toHaveLength(1)
    expect(
      found('link-token-on-load', {
        'src/app/reset/page.tsx': `import { spend } from './spend'\n${page('  const check = useCallback(() => spend(token), [token])\n  useEffect(() => { void check() }, [check])')}`,
        'src/app/reset/spend.ts': "export async function spend(token: string) { return fetch('/api/reset', { method: 'POST', body: token }) }",
      }),
    ).toHaveLength(1)
  })

  it('follows the token under another name, in a variable or handed to a function', () => {
    expect(
      found('link-token-on-load', {
        'src/app/reset/page.tsx': page("  useEffect(() => { const body = JSON.stringify({ token }); fetch('/api/reset', { method: 'POST', body }) }, [token])"),
      }),
    ).toHaveLength(1)
    expect(
      found('link-token-on-load', {
        'src/app/reset/page.tsx': page("  const check = (value: string) => fetch('/api/reset', { method: 'POST', body: value })\n  useEffect(() => { check(token) }, [token])"),
      }),
    ).toHaveLength(1)
  })

  it('follows the token into a form, an object and a variable filled later', () => {
    const post = (before: string, sent = 'body') => found('link-token-on-load', { 'src/app/reset/page.tsx': page(`  useEffect(() => { ${before}; fetch('/api/reset', { method: 'POST', body: ${sent} }) }, [])`) })
    expect(post("const form = new FormData(); form.append('token', token)", 'form')).toHaveLength(1)
    expect(post("const form = new URLSearchParams(); form.set('token', token)", 'form')).toHaveLength(1)
    expect(post('const payload = {}; payload.token = token', 'JSON.stringify(payload)')).toHaveLength(1)
    expect(post('let body; body = JSON.stringify({ token })')).toHaveLength(1)
    expect(post("const body = JSON.stringify({ lang: 'sv' })")).toEqual([])
  })

  it('knows the token by where it is read, whatever it is called', () => {
    const asks = (read: string, sent: string) =>
      found('link-token-on-load', {
        'src/app/reset/page.tsx': `export default function Page({ params }) {\n  ${read}\n  useEffect(() => { fetch('/api/reset', { method: 'POST', body: ${sent} }) }, [])\n}`,
      })
    expect(asks("const secret = useSearchParams().get('token')", 'secret')).toHaveLength(1)
    expect(asks("const secret = searchParams.get('t') ?? ''", 'JSON.stringify({ secret })')).toHaveLength(1)
    expect(asks("const lang = searchParams.get('lang'); const has = searchParams.get('token')", 'lang')).toEqual([])
    expect(asks("const has = searchParams.get('code')", 'params.code')).toHaveLength(1)
  })

  it('looks again at a helper that is first called without the token and then with it', () => {
    const helper = "  const send = (value?: string) => fetch('/api/reset', { method: 'POST', body: value })\n  const first = () => send()\n  const then = () => send(token)"
    expect(found('link-token-on-load', { 'src/app/reset/page.tsx': page(`${helper}\n  useEffect(() => { first(); then() }, [])`) })).toHaveLength(1)
    expect(found('link-token-on-load', { 'src/app/reset/page.tsx': page(`${helper}\n  useEffect(() => { first() }, [])`) })).toEqual([])
  })

  it('leaves a request that carries no token, whatever else the effect reads', () => {
    const log = "fetch('/api/log', { method: 'POST', body: JSON.stringify({ reason: error.code }) })"
    expect(found('link-token-on-load', { 'src/app/reset/page.tsx': page(`  useEffect(() => { if (token) ${log} }, [token])`) })).toEqual([])
  })

  it('leaves a read on load and a token sent by the button', () => {
    expect(found('link-token-on-load', { 'src/app/reset/page.tsx': page('  useEffect(() => { fetch(`/api/reset?token=${token}`) }, [token])') })).toEqual([])
    expect(
      found('link-token-on-load', {
        'src/app/reset/page.tsx': page("  useEffect(() => { document.title = 'x' }, [])\n  const send = () => fetch('/api/reset', { method: 'POST', body: token })\n  return <button onClick={send} />"),
      }),
    ).toEqual([])
  })
})

describe('front-matter-text', () => {
  it('finds a value YAML reads as something else, or not at all', () => {
    expect(found('front-matter-text', { 'skills/a/SKILL.md': '---\nname: a\nargument-hint: [year] [month]\n---\n' })).toHaveLength(1)
    expect(found('front-matter-text', { 'skills/a/SKILL.md': '---\nname: a\nargument-hint: [year]\n---\n' })).toEqual(['skills/a/SKILL.md argument-hint'])
    expect(found('front-matter-text', { 'docs/a.md': '---\ntitle: 2026\ndescription:\n---\n' })).toEqual(['docs/a.md title', 'docs/a.md description'])
  })

  it('leaves quoted values, other fields and a page without a header', () => {
    expect(found('front-matter-text', { 'skills/a/SKILL.md': "---\nname: a\nargument-hint: '[year] [month]'\ntags: [a, b]\n---\n" })).toEqual([])
    expect(found('front-matter-text', { 'README.md': 'Text\n---\ntitle: 2026\n---\n' })).toEqual([])
  })
})

describe('workflow-cancels-main', () => {
  const workflow = (text: string) => found('workflow-cancels-main', { '.github/workflows/scan.yml': text })
  const CANCEL = 'concurrency:\n  group: scan\n  cancel-in-progress: true\n'

  it('finds a run on main the next push cuts off', () => {
    expect(workflow(`on: push\n${CANCEL}`)).toEqual(['.github/workflows/scan.yml the workflow'])
    expect(workflow(`on:\n  push:\n    branches: [main]\n${CANCEL}`)).toHaveLength(1)
    expect(workflow('on: [push]\njobs:\n  scan:\n    concurrency:\n      group: x\n      cancel-in-progress: true\n')).toEqual(['.github/workflows/scan.yml job scan'])
  })

  it('reads the same thing written in other ways', () => {
    expect(workflow('on: push\nconcurrency:\n  group: scan\n  cancel-in-progress: ${{ true }}\n')).toHaveLength(1)
    expect(workflow(`on:\n  push:\n    branches: main\n${CANCEL}`)).toHaveLength(1)
    expect(workflow(`on:\n  push:\n    branches-ignore: [docs]\n${CANCEL}`)).toHaveLength(1)
  })

  it('leaves a push that main is kept out of, and a group no other run is in', () => {
    expect(workflow(`on:\n  push:\n    branches-ignore: [main]\n${CANCEL}`)).toEqual([])
    expect(workflow('on: push\nconcurrency:\n  group: scan-${{ github.run_id }}\n  cancel-in-progress: true\n')).toEqual([])
    expect(workflow('on: push\nconcurrency:\n  group: scan-${{ github.sha }}\n  cancel-in-progress: true\n')).toEqual([])
  })

  it('leaves pull requests, tags and a run that waits', () => {
    expect(workflow(`on: pull_request\n${CANCEL}`)).toEqual([])
    expect(workflow(`on:\n  push:\n    tags: ['v*']\n${CANCEL}`)).toEqual([])
    expect(workflow("on: push\nconcurrency:\n  group: scan\n  cancel-in-progress: ${{ github.event_name == 'pull_request' }}\n")).toEqual([])
  })
})

describe('an exception that names its reason', () => {
  it('silences its own finding, and is told of when it matches nothing', () => {
    const rule = {
      rule: 'x',
      wants: () => true,
      load: () => true,
      find: (files: Map<string, unknown>) => [...files.keys()].map((file) => ({ file, what: 'x' })),
      allowed: { 'src/a.ts x': 'right as it is', 'src/gone.ts x': 'was right once' },
    }
    const idle: string[] = []
    const loaded = new Map(['src/a.ts', 'src/b.ts'].map((file) => [file, { x: true }]))
    expect(findAll([rule], loaded, idle)).toEqual({ x: [{ file: 'src/b.ts', what: 'x' }] })
    expect(idle).toEqual(['x: src/gone.ts x'])
  })
})

describe('the list of what predates a rule', () => {
  const at = (file: string, what: string) => ({ file, what })
  const names = { rule: 'names', named: true }
  const kinds = { rule: 'kinds' }

  it('reports what is new and what is gone, and follows a name that moved', () => {
    const listed = ['src/a.ts one', 'src/a.ts two']
    expect(againstBaseline(names, [at('src/a.ts', 'one'), at('src/b.ts', 'two'), at('src/b.ts', 'three')], listed)).toEqual({
      added: [at('src/b.ts', 'three')],
      gone: ['src/a.ts two'],
    })
  })

  it('gives no room for a mistake that was put right in another file, unless that file moved', () => {
    const [listed, now] = [['src/a.ts argument-hint'], [at('src/b.ts', 'argument-hint')]]
    expect(againstBaseline(kinds, now, listed, () => true).added).toEqual(now)
    expect(againstBaseline(kinds, now, listed, (file: string) => file !== 'src/a.ts').added).toEqual([])
  })

  it('never grows, except by a rule it does not know yet', () => {
    const now = { names: [at('src/b.ts', 'one'), at('src/b.ts', 'new')], kinds: [at('src/a.ts', 'x')] }
    expect(lowerBaseline([names, kinds], now, { names: ['src/a.ts one', 'src/a.ts gone'] })).toEqual({ names: ['src/b.ts one'], kinds: ['src/a.ts x'] })
  })

  it('refuses a rule file that explains nothing or is named wrong', () => {
    expect(() => validateTreeRule({ rule: 'x' }, 'x.mjs')).toThrow('missing says')
    expect(() => validateTreeRule({ ...rules[0], rule: 'x' }, 'y.mjs')).toThrow('rule is named x')
  })
})
