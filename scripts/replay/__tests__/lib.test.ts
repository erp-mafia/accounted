import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  exportsOf,
  goneImports,
  guardFindings,
  importGraph,
  isPgTest,
  isUnitTest,
  lostNames,
  nearestOwner,
  nearestTests,
  patchedFiles,
  redCases,
  resolveImport,
  shardOf,
  sqlObjects,
  syntaxError,
  unasked,
  verdict,
} from '../lib.mjs'

const PATCH = `diff --git a/src/lib/a.ts b/src/lib/a.ts
--- a/src/lib/a.ts
+++ b/src/lib/a.ts
@@ -1 +1 @@
-export const a = 1
+export const a = 2
diff --git a/supabase/migrations/20991231000001_undo.sql b/supabase/migrations/20991231000001_undo.sql
new file mode 100644
--- /dev/null
+++ b/supabase/migrations/20991231000001_undo.sql
@@ -0,0 +1 @@
+SELECT 1;
`

describe('a patch', () => {
  it('names the files it changes and adds', () => {
    expect(patchedFiles(PATCH)).toEqual(['src/lib/a.ts', 'supabase/migrations/20991231000001_undo.sql'])
  })
})

describe('the tests nearest to a change', () => {
  let root: string
  const write = (file: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true })
    fs.writeFileSync(path.join(root, file), text)
  }

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'replay-lib-'))
    write('src/lib/a.ts', 'export const a = 1')
    write('src/lib/b.ts', "import { a } from './a'\nexport const b = a")
    write('src/lib/c/index.ts', "import { b } from '@/lib/b'\nexport const c = b")
    write('src/lib/__tests__/a.test.ts', "import { a } from '../a'")
    write('src/lib/__tests__/b.pg.test.ts', "import { b } from '../b'")
    write('src/app/__tests__/far.test.ts', "vi.mock('@/lib/c', () => ({ c: 1 }))")
    write('src/app/__tests__/other.test.ts', "import path from 'node:path'")
  })
  afterEach(() => fs.rmSync(root, { recursive: true }))

  it('come nearest first, through mocks and folders, without the ones that load nothing of it', () => {
    const { importers } = importGraph(root)
    expect(nearestTests(['src/lib/a.ts'], importers)).toEqual(['src/lib/__tests__/a.test.ts', 'src/app/__tests__/far.test.ts'])
    expect(nearestTests(['src/lib/a.ts'], importers, isPgTest)).toEqual(['src/lib/__tests__/b.pg.test.ts'])
  })

  it('a finding in a file no patch names belongs to the change that file loads nearest', () => {
    const { imports } = importGraph(root)
    const owners = new Map([['src/lib/a.ts', 'far bug'], ['src/lib/b.ts', 'near bug']])
    expect(nearestOwner('src/lib/c/index.ts', imports, owners)).toBe('near bug')
    expect(nearestOwner('src/app/__tests__/other.test.ts', imports, owners)).toBeNull()
  })

  it('two changes equally near own nothing', () => {
    write('src/lib/d.ts', "import './a'\nimport './b'")
    const { imports } = importGraph(root)
    expect(nearestOwner('src/lib/d.ts', imports, new Map([['src/lib/a.ts', 'one'], ['src/lib/b.ts', 'two']]))).toBeNull()
  })
})

describe('resolveImport', () => {
  const files = new Set(['src/lib/x.ts', 'src/lib/y/index.tsx', 'tests/helpers.ts', 'scripts/z.mjs'])

  it('follows the aliases, folders and a .js that is a .ts', () => {
    expect(resolveImport('src/app/page.tsx', '@/lib/x', files)).toBe('src/lib/x.ts')
    expect(resolveImport('src/lib/x.ts', './y', files)).toBe('src/lib/y/index.tsx')
    expect(resolveImport('src/lib/x.ts', '@/tests/helpers', files)).toBe('tests/helpers.ts')
    expect(resolveImport('src/lib/x.ts', '@/scripts/z.mjs', files)).toBe('scripts/z.mjs')
    expect(resolveImport('src/lib/y/index.tsx', '../x.js', files)).toBe('src/lib/x.ts')
    expect(resolveImport('src/lib/x.ts', 'react', files)).toBeNull()
  })
})

describe('kinds of tests', () => {
  it('tells the unit tests from those that need a database or the simulated company', () => {
    expect(['a.test.ts', 'a.pg.test.ts', 'a.tool.test.ts', 'a.sim.test.ts', 'a.ts'].filter(isUnitTest)).toEqual(['a.test.ts'])
    expect(['a.test.ts', 'a.pg.test.ts'].filter(isPgTest)).toEqual(['a.pg.test.ts'])
  })
})

describe('what a migration changes', () => {
  it('is its functions, triggers and views, and the tables it alters', () => {
    expect(
      sqlObjects(`CREATE OR REPLACE FUNCTION public.close_period(p uuid) RETURNS void AS $$ $$;
        create trigger keep_lines BEFORE UPDATE ON lines;
        CREATE CONSTRAINT TRIGGER balanced AFTER INSERT ON lines;
        CREATE VIEW open_items AS SELECT 1;
        ALTER TABLE IF EXISTS ONLY public.invoices ADD COLUMN x int;
        ALTER FUNCTION close_period(uuid) SET search_path = public;
        SELECT pg_temp.put_back('public.reopen_period(uuid)', $now$x$now$, $was$y$was$);`),
    ).toEqual(['close_period', 'keep_lines', 'balanced', 'open_items', 'invoices', 'reopen_period'])
  })
})

describe('what a run says', () => {
  it('lists the failed cases of a Vitest report, and a file that never got to one', () => {
    const report = {
      testResults: [
        { status: 'passed', name: '/r/a.test.ts', assertionResults: [{ status: 'passed', fullName: 'a works' }] },
        { status: 'failed', name: '/r/src/b.test.ts', assertionResults: [{ status: 'failed', fullName: 'b holds', failureMessages: ['AssertionError: 1\n at x'] }] },
        { status: 'failed', name: '/r/src/c.test.ts', message: 'Cannot find module\nmore', assertionResults: [] },
      ],
    }
    expect(redCases(report, '/r')).toEqual([
      { file: 'src/b.test.ts', test: 'b holds', message: 'AssertionError: 1' },
      { file: 'src/c.test.ts', test: null, message: 'Cannot find module' },
    ])
  })

  it('reads the files a guard names, from src or from the root, under the rule that names them', () => {
    const exists = (file: string) => ['src/lib/a.ts', 'scripts/b.mjs', '.github/workflows/c.yml'].includes(file)
    const output = [
      '✗ naive-ore-round: 1 new',
      '    lib/a.ts:12 Math.round(x * 100) / 100',
      '  → use roundOre() from src/lib/money.ts',
      '✗ workflow-cancels-main: a push to main is cancelled',
      '    .github/workflows/c.yml:3 cancel-in-progress',
      '    lib/gone.ts:1 not in this tree',
      'scripts/b.mjs is no finding: it is not indented',
    ].join('\n')
    expect(guardFindings(output, exists)).toEqual([
      { rule: 'naive-ore-round', file: 'src/lib/a.ts', line: 12 },
      { rule: 'workflow-cancels-main', file: '.github/workflows/c.yml', line: 3 },
    ])
  })

  it('keeps a rule that is red and only counts, and does not take the advice for a finding', () => {
    const output = [
      '✗ bare-error: 2 bare errors in src/server (baseline 0, +2).',
      '  → Throw a coded refusal instead, with a code',
      '    from lib/errors/codes.ts, or add one there.',
      '',
      '✗ one-definition: 1 line(s) write a rule that has one definition:',
      '    lib/a.ts:12 (window-years)',
      '      use windowYears from lib/errors/codes.ts',
      '  → one home for a rule: lib/errors/codes.ts',
    ].join('\n')
    expect(guardFindings(output, (file: string) => ['src/lib/a.ts', 'src/lib/errors/codes.ts'].includes(file))).toEqual([
      { rule: 'bare-error', file: null, line: null },
      { rule: 'one-definition', file: 'src/lib/a.ts', line: 12 },
    ])
  })

  it('says where a source file stops being one', () => {
    expect(syntaxError('src/a.ts', 'const a = 1\nconst = 2')).toMatchObject({ check: 'types', file: 'src/a.ts', line: 2 })
    expect(syntaxError('src/a.ts', 'const a = 1')).toBeNull()
    expect(syntaxError('a.sql', 'not code (')).toBeNull()
  })
})

describe('shardOf', () => {
  it('deals every bug to exactly one shard', () => {
    const bugs = Array.from({ length: 11 }, (_, index) => index)
    const shards = [1, 2, 3, 4].map((shard) => shardOf(bugs, shard, 4))
    expect(shards.flat().sort((a, b) => a - b)).toEqual(bugs)
    expect(Math.max(...shards.map((one) => one.length)) - Math.min(...shards.map((one) => one.length))).toBeLessThanOrEqual(1)
  })
})

describe('unasked', () => {
  const says = (message: string, { test = 'b holds' as string | null, kind = 'unit' } = {}) => unasked({ test, message }, kind)?.outcome ?? 'an answer'
  const pg = { kind: 'pg' }

  it('is null for a test that got its answer and found it wrong', () => {
    expect(says('AssertionError: expected 1 to be 2')).toBe('an answer')
    expect(says("TypeError: Cannot read properties of undefined (reading 'id')")).toBe('an answer')
    expect(says('error: new row violates row-level security policy', pg)).toBe('an answer')
  })

  it('is unclear when the test never got to ask', () => {
    expect(says('Error: Cannot find module', { test: null })).toBe('unclear')
    // The first line Vitest 4.1 reports for a test, or a hook, that timed out.
    expect(says('Error: STACK_TRACE_ERROR')).toBe('unclear')
    expect(says('Error: Hook timed out in 20000ms.')).toBe('unclear')
    expect(says('Error: Timed out in waitFor!')).toBe('unclear')
    expect(says('Error: ENOSPC: no space left on device, write')).toBe('unclear')
    expect(says('Error: pg-real: no free worker database among 2 after 60 seconds.', pg)).toBe('unclear')
    expect(says('Error: Client has encountered a connection error and is not queryable', pg)).toBe('unclear')
    expect(says('error: terminating connection due to administrator command', pg)).toBe('unclear')
  })

  it('is stale when the undo names something that is gone', () => {
    expect(says('ReferenceError: roundedShare is not defined')).toBe('stale')
    expect(says('TypeError: (0 , __vite_ssr_import_1__.renamed) is not a function')).toBe('stale')
    expect(says('TypeError: supabase.from is not a function')).toBe('stale')
    expect(says('TypeError: money.Rounder is not a constructor')).toBe('stale')
    expect(says('Error: [vitest] No "requireCompanyId" export is defined on the "@/lib/company/context" mock. Did you forget to return it from "vi.mock"?')).toBe('stale')
    expect(says('error: column "old_name" does not exist', pg)).toBe('stale')
    expect(says('error: record "new" has no field "old_name"', pg)).toBe('stale')
  })

  it('reads the error an assertion quotes', () => {
    expect(says('AssertionError: promise rejected "ReferenceError: settled is not defined" instead of resolving')).toBe('stale')
    expect(says("AssertionError: expected [Function] to throw error matching /closed/ but got 'cells is not defined'")).toBe('stale')
    expect(says('AssertionError: promise rejected "error: function old_name(uuid) does not exist" instead of resolving', pg)).toBe('stale')
  })

  it('takes what a mock says of the database for an answer', () => {
    expect(says('AssertionError: expected "column company_settings.x does not exist" to be null')).toBe('an answer')
    expect(says('AssertionError: expected ECONNRESET to be null')).toBe('an answer')
  })
})

describe('goneImports', () => {
  const tree: Record<string, string> = {
    'src/lib/a.ts': 'export const kept = 1\nconst private_ = 2\nexport type Row = { id: string }',
    'src/lib/index.ts': "export * from './a'",
  }
  const gone = (text: string) => goneImports('src/app/page.tsx', text, (file: string) => tree[file] ?? null)

  it('finds a file and a name that are not there any more, also through a barrel', () => {
    expect(gone("import { removed } from '@/lib/a'\nremoved()")).toEqual(['src/app/page.tsx takes removed from src/lib/a.ts, which does not export it'])
    expect(gone("import { removed } from '@/lib'\nremoved()")).toHaveLength(1)
    expect(gone("import * as a from '@/lib/a'\na.removed()")).toHaveLength(1)
    expect(gone("import { kept } from '@/lib/b'\nkept")).toEqual(['src/app/page.tsx loads @/lib/b, which is gone'])
  })

  it('finds a name its file still has and exports no longer', () => {
    expect(gone("import { private_ } from '@/lib/a'\nprivate_")).toHaveLength(1)
  })

  it('leaves what is there, a type, and a package', () => {
    expect(gone("import { kept, Row } from '@/lib'\nimport * as a from '../lib/a'\nimport { z } from 'zod'\na.kept")).toEqual([])
  })
})

describe('exportsOf', () => {
  const names = (text: string) => [...exportsOf('src/x.ts', text).names]

  it('names values and types, each way of exporting them', () => {
    expect(names('export async function a() {}\nexport const b = 1, c = 2\nexport interface D {}\nexport type E = 1\nconst f = 1')).toEqual(['a', 'b', 'c', 'D', 'E'])
    expect(names('export const { a, b: { c }, ...rest } = x\nexport const [d, , e] = y')).toEqual(['a', 'c', 'rest', 'd', 'e'])
    expect(names("export { a, b as c } from './y'\nexport * as all from './z'\nexport { d }")).toEqual(['a', 'c', 'all', 'd'])
    expect(names('export default function A() {}')).toEqual(['default'])
    expect(names('export default { a: 1 }')).toEqual(['default'])
  })

  it('says which files it passes on whole', () => {
    expect(exportsOf('src/index.ts', "export * from './y'").stars).toEqual(['./y'])
  })
})

describe('lostNames', () => {
  const lost = (now: string, { before = 'export const x = 1', file = 'src/x.tsx' } = {}) => lostNames(file, before, now)

  it('finds a name whose declaration the undo took away', () => {
    const declared = 'const settled = 1\nexport const total = (rows: number[]) => rows.length + settled'
    expect(lost('export const total = (rows: number[]) => rows.length + settled', { before: declared })).toEqual(['settled'])
    expect(lost('export const row = { settled }')).toEqual(['settled'])
    expect(lost('export const page = <Dialog open />')).toEqual(['Dialog'])
    expect(lost('const run = () => start()', { file: 'scripts/x.mjs', before: 'const start = () => 1' })).toEqual(['start'])
  })

  it('leaves what the file, an import, the language or the browser declares', () => {
    expect(lost("import { a } from './a'\nconst b = a\nexport const c = () => window.open(JSON.stringify([b, new URL('https://example.com')]))")).toEqual([])
    expect(lost('SELECT nothing', { file: 'x.sql' })).toEqual([])
  })

  it('leaves what was undeclared before: Node and React declare it for every file', () => {
    expect(lost('export const y = process.env.B', { before: 'export const y = process.env.A' })).toEqual([])
  })
})

describe('verdict', () => {
  const test = { check: 'unit', file: 'src/lib/__tests__/a.test.ts' }
  const guard = { check: 'guards', rule: 'one-definition', file: 'src/lib/a.ts' }
  const slow = { ...test, nothing: { outcome: 'unclear', why: 'a test ran out of time' } }

  it('is caught when every recorded check found something', () => {
    const found = [{ ...test, text: 'a holds: 1' }, { ...guard, text: 'src/lib/a.ts:3' }, { check: 'types', rule: 'TS2339', file: 'src/lib/a.ts' }]
    expect(verdict([test, guard], found)).toEqual({ outcome: 'caught', detail: `${test.file}: a holds: 1; ${guard.file} (guards one-definition): src/lib/a.ts:3` })
  })

  it('is missed when one stayed green, however much else went red', () => {
    expect(verdict([test, guard], [{ check: 'unit', file: 'src/lib/__tests__/b.test.ts' }, { ...guard, rule: 'utc-today' }])).toEqual({
      outcome: 'missed',
      detail: `${test.file}, ${guard.file} (guards one-definition)`,
    })
    expect(verdict([guard], [{ ...guard, file: 'src/lib/of-another-bug.ts' }]).outcome).toBe('missed')
    expect(verdict([test, guard], [slow])).toEqual({ outcome: 'missed', detail: `${guard.file} (guards one-definition)` })
  })

  it('says why a red one that never asked says nothing, unless a case beside it did', () => {
    expect(verdict([test], [slow])).toEqual({ outcome: 'unclear', detail: `${test.file}: a test ran out of time` })
    expect(verdict([test], [{ ...test, nothing: { outcome: 'stale', why: 'gone' } }, slow])).toEqual({ outcome: 'stale', detail: `${test.file}: gone` })
    expect(verdict([test], [slow, { ...test, text: 'a holds: 1', nothing: null }]).outcome).toBe('caught')
  })
})
