/**
 * Proof that the dropped-read-error guard finds a Supabase read whose `error`
 * is let go, and leaves alone every read that keeps it, every answer it cannot
 * know anything about, and a site that says why a failed read may pass for an
 * empty one. Fixtures live in an OS temp directory the test deletes.
 */
import { describe, it, expect, afterAll } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { findDroppedReadErrors, findDroppedReadErrorsInSource } from '../dropped-read-error.mjs'

const tempDirs: string[] = []
afterAll(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true })
})

/** Lines flagged in a function body. */
const flagged = (body: string) =>
  findDroppedReadErrorsInSource('x.ts', `async function f() {\n${body}\n}`).map((f) => f.line - 1)

const READ = `supabase.from('invoice_payments').select('id').eq('id', id)`

describe('dropped-read-error guard', () => {
  it.each([
    ['a destructured read', `const { data } = await ${READ}`],
    ['a renamed answer', `const { data: existing } = await ${READ}.maybeSingle()`],
    ['a default', `const { data = [] } = await ${READ}`],
    ['a cast or parenthesised read', `const { data } = (await ${READ}) as { data: Row[] }`],
    ['a count', `const { count } = await supabase.from('t').select('id', { count: 'exact', head: true })`],
    ['an rpc', `const { data } = await supabase.rpc('latest_rate', { p_id: id })`],
    ['a client made on the spot', `const { data } = await createServiceClient().from('t').select('id')`],
    ['error renamed to be ignored', `const { data, error: _error } = await ${READ}`],
    ['the answer read off the await', `const rows = (await ${READ}).data ?? []`],
    ['an answer taken in then', `const p = ${READ}.then(({ data }) => data ?? [])`],
    ['a quoted key', `const { 'data': rows } = await ${READ}`],
    ['a choice between two reads', `const { data } = await (a ? ${READ} : ${READ}.limit(1)).order('id')`],
    ['a choice with a read in one branch', `const { data } = a ? { data: null } : await ${READ}`],
    ['a choice made inside the await', `const { data } = await (a ? ${READ} : Promise.resolve({ data: null }))`],
    ['a read in slices', `const { data } = await readInSlices<Row>(ids, (slice) => ${READ}.in('id', slice))`],
    ['a filter that is chained on', `const { data } = await onlyOpen(${READ}).limit(1)`],
    ['a read held to a deadline', `const { data } = await queryInExecutionBudget(${READ}, BY_KEY)`],
    ["a read held to a migration's deadline", `const { data } = await withinMigrationDeadline(${READ}, deadline)`],
    ['a kept answer of a read held to a deadline', `const read = await queryInExecutionBudget(${READ})\nuse(read.data)`],
  ])('flags %s', (_name, body) => {
    expect(flagged(body)).toEqual([1])
  })

  it('flags a query kept in a variable, declared in the same or an outer block', () => {
    expect(flagged(`let query = ${READ}\nif (a) query = query.eq('a', a)\nconst { data } = await query`)).toEqual([3])
    expect(flagged(`const base = ${READ}\nif (a) {\nconst { data } = await base.limit(1)\n}`)).toEqual([3])
  })

  it('flags a then in a file without an await, however it is spaced', () => {
    expect(findDroppedReadErrorsInSource('x.ts', `export const p = ${READ}\n  .then (({ data }) => data)`)).toHaveLength(1)
  })

  it('flags the elements of a Promise.all that let error go, up to a spread', () => {
    const all = `const [{ data: a }, { data: b, error }, c] = await Promise.all([\n${READ},\n${READ},\n${READ},\n])`
    expect(flagged(all)).toEqual([1])
    expect(flagged(`const [{ data }] = await Promise.all([a ? ${READ} : Promise.resolve({ data: null })])`)).toEqual([1])
    expect(flagged(`const [{ data }] = await Promise.all([queryInExecutionBudget(${READ}, BY_KEY)])`)).toEqual([1])
    expect(flagged(`const [x, { data }] = await Promise.all([...others, ${READ}])`)).toEqual([])
    expect(flagged(`const [rows, { data }] = await Promise.all([readRows(), readOther()])`)).toEqual([])
  })

  it.each([
    ['a kept answer whose data is used', `const read = await ${READ}\nuse(read.data)`],
    ['a kept answer in a let', `let read = await ${READ}\nif (!read.data) read = await ${READ}.limit(1)\nuse(read.data)`],
    ['a kept count', `const read = await supabase.from('t').select('id', { count: 'exact', head: true })\nreturn read.count ?? 0`],
    ['a kept answer destructured later without error', `const read = await ${READ}\nconst { data } = read`],
    ['a kept answer behind a cast or a non-null mark', `const read = await ${READ}\nconst rows = (read as R).data!\nuse(read!.data)`],
    ['a kept answer from a choice of reads', `const read = a ? await ${READ} : await ${READ}.limit(1)\nuse(read.data)`],
    ['a kept answer used in a closure', `const read = await ${READ}\nreturn rows.map((r) => read.data?.find((x) => x.id === r.id))`],
  ])('flags %s', (_name, body) => {
    expect(flagged(body)).toEqual([1])
  })

  it('flags a kept Promise.all element whose error is never read, and only that one', () => {
    const all = `const [a, b, c] = await Promise.all([\n${READ},\n${READ},\nreadOther(),\n])\nif (a.error) throw a.error\nuse(a.data, b.data, c.data)`
    expect(flagged(all)).toEqual([1])
    expect(flagged(`const [\na,\nb,\n] = await Promise.all([${READ}, ${READ}])\nif (a.error) throw a.error\nuse(a.data, b.data)`)).toEqual([3])
  })

  it.each([
    ['its error read', `const read = await ${READ}\nif (read.error) throw read.error\nuse(read.data)`],
    ['its error read after the data', `const read = await ${READ}\nconst rows = read.data ?? []\nif (read.error) return fail()`],
    ['its error read with optional chaining', `const read = await ${READ}\nif (read?.error) return\nuse(read.data)`],
    ['its error destructured', `const read = await ${READ}\nconst { data, error } = read\nif (error) throw error`],
    ['it passed whole to a call', `const read = await ${READ}\nconst period = requirePeriod(read)\nuse(read.data)`],
    ['it put into an array', `const [a, b] = await Promise.all([${READ}, ${READ}])\nfor (const r of [a, b]) if (r.error) throw r.error\nuse(a.data, b.data)`],
    ['it put into an object', `const read = await ${READ}\nreport({ read })\nuse(read.data)`],
    ['it put into an object under a key', `const read = await ${READ}\nreport({ answer: read })\nuse(read.data)`],
    ['it spread', `const read = await ${READ}\nreturn { ...read, rows: read.data }`],
    ['it returned whole', `const read = await ${READ}\nif (read.data) log(read.data)\nreturn read`],
    ['it given another name', `const read = await ${READ}\nconst answer = read\nuse(read.data)`],
    ['it destructured with a rest element', `const read = await ${READ}\nconst { data, ...rest } = read`],
    ['nothing taken from it', `const read = await ${READ}\nlog('done')`],
    ['a write kept whole', `const written = await supabase.from('t').insert(row).select('id').single()\nuse(written.data)`],
    ['a helper answer kept whole', `const read = await readInvoice(supabase, id)\nuse(read.data)`],
    [
      'an inner name of the same spelling',
      `const read = await ${READ}\nif (read.error) throw read.error\nconst g = (read: R) => read.data\n{\nconst read = other\nuse(read.data)\n}`,
    ],
    ['a property of the same name', `const read = await ${READ}\nif (read.error) return\nuse(x.read.data, { read: 1 })`],
  ])('leaves alone a kept answer with %s', (_name, body) => {
    expect(flagged(body)).toEqual([])
  })

  it('does not take the error read of an inner name of the same spelling for the outer one', () => {
    expect(flagged(`const read = await ${READ}\nuse(read.data)\nconst g = (read: R) => read.error`)).toEqual([1])
    expect(flagged(`const read = await ${READ}\nuse(read.data)\nfor (const read of others) if (read.error) throw read.error`)).toEqual([1])
  })

  it('takes a marker on a kept answer', () => {
    expect(flagged(`// read-error-ignored: only a label\nconst read = await ${READ}\nuse(read.data)`)).toEqual([])
    expect(flagged(`const [\n// read-error-ignored: only a label\na,\nb,\n] = await Promise.all([${READ}, ${READ}])\nuse(a.data, b.data)`)).toEqual([4])
  })

  it.each([
    ['error taken', `const { data, error } = await ${READ}`],
    ['error taken under another name', `const { data, error: readError } = await ${READ}`],
    ['the whole answer kept', `const read = await ${READ}\nif (read.error) throw read.error\nuse(read.data)`],
    ['a rest element', `const { data, ...rest } = await ${READ}`],
    ['a chain that throws', `const { data } = await ${READ}.throwOnError()`],
    ['an answer made by then', `const { data } = await ${READ}.then(orThrow)`],
    ['a write', `const { data } = await supabase.from('t').update({ a }).eq('id', id).select('id')`],
    ['an insert', `const { data } = await supabase.from('t').insert(row).select('id').single()`],
    ['storage', `const { data } = await supabase.storage.from('documents').download(path)`],
    ['a public url', `const { data } = supabase.storage.from('documents').getPublicUrl(path)`],
    ['auth', `const { data } = await supabase.auth.getUser()`],
    ['a helper with an answer of its own', `const { data } = await readInvoice(supabase, id)`],
    ['a helper that is handed the query', `const { data } = await readOrThrow(${READ})`],
    ['a fetch body', `const { data } = await res.json()`],
    ['a parameter of the same name as a query', `const query = ${READ}\nconst g = async (query: Q) => { const { data } = await query }`],
    ['a choice that keeps the error', `const { data, error } = a ? { data: null, error: null } : await ${READ}`],
    ['a destructured value of the same name', `const query = ${READ}\n{\nconst { query } = other\nconst { data } = await query\n}`],
    ['a destructured parameter of the same name', `const query = ${READ}\nconst g = async ({ query }: Q) => { const { data } = await query }`],
    ['a loop variable of the same name', `const query = ${READ}\nfor (const query of others) { const { data } = await query }`],
    ['error taken under a quoted key', `const { data, 'error': readError } = await ${READ}`],
    ['only the status', `const { status } = await ${READ}`],
    ['error taken from a read held to a deadline', `const { data, error } = await queryInExecutionBudget(${READ}, BY_KEY)`],
    ['a write held to a deadline', `const { data } = await queryInExecutionBudget(supabase.from('t').update({ a }).eq('id', id).select('id'), BY_KEY)`],
    ['a helper of its own answer held to a deadline', `const { data } = await queryInExecutionBudget(readInvoice(supabase, id), BY_KEY)`],
  ])('leaves alone %s', (_name, body) => {
    expect(flagged(body)).toEqual([])
  })

  it('takes a marker with its reason, on the line above or beside the read', () => {
    const marked = `// read-error-ignored: the name is a label, shown as "okänd" without it`
    expect(flagged(`${marked}\nconst { data } = await ${READ}`)).toEqual([])
    expect(flagged(`${marked}\n// and nothing is decided on it\nconst { data } = await ${READ}`)).toEqual([])
    expect(flagged(`const { data } = await ${READ} ${marked}`)).toEqual([])
    expect(flagged(`${marked}\nconst name =\n(await ${READ}).data`)).toEqual([])
    expect(flagged(`const [\n${marked}\n{ data: a },\n{ data: b },\n] = await Promise.all([${READ}, ${READ}])`)).toEqual([4])
  })

  it('does not take a marker without a reason, or one that belongs to another statement', () => {
    expect(flagged(`// read-error-ignored:\nconst { data } = await ${READ}`)).toEqual([2])
    expect(flagged(`// read-error-ignored: <reason>\nconst { data } = await ${READ}`)).toEqual([2])
    expect(flagged(`// the error is ignored here\nconst { data } = await ${READ}`)).toEqual([2])
    expect(
      flagged(`// read-error-ignored: a label\nconst { data: a } = await ${READ}\nconst { data: b } = await ${READ}`),
    ).toEqual([3])
  })

  it('spends one marker on one read, so a read added beside a marked one is found', () => {
    const marker = '// read-error-ignored: a label'
    expect(flagged(`${marker}\nconst [{ data: a }, { data: b }] = await Promise.all([${READ}, ${READ}])`)).toEqual([2])
    expect(flagged(`${marker}\nreturn {\na: (await ${READ}).data,\nb: (await ${READ}).data,\n}`)).toEqual([4])
  })

  it('finds the lookup of a key, a link or a token in every scanned directory, and no other read there', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dropped-read-error-'))
    tempDirs.push(root)
    const lookups = [
      `.from('invites').select('id').eq('token_hash', hash).maybeSingle()`,
      `.from('signers').select('id').contains('earlier_token_hashes', [hash]).maybeSingle()`,
      `.from('sittings').select('id').eq('link_id', id).eq('session_hash', hash).maybeSingle()`,
      `.from('calendar_feeds').select('*').eq('feed_token', token).single()`,
      `.from('subscriptions').select('company_id, auth_secret').eq('orgnr', orgnr).maybeSingle()`,
    ]
    const body = [
      ...lookups.map((read, i) => `  const { data: a${i} } = await db${read}`),
      ...lookups.map((read, i) => `  const { data: b${i}, error: e${i} } = await db${read}`),
      `  const { data: other } = await db.from('companies').select('name').eq('id', id).maybeSingle()`,
    ]
    for (const file of [
      'lib/wiki/links.ts',
      'app/api/wiki/route.ts',
      'app/(auth)/auth/callback/route.ts',
      'app/wiki/[token]/page.tsx',
      'extensions/general/wiki/links.ts',
      'lib/wiki/__tests__/links.test.ts',
    ]) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true })
      fs.writeFileSync(path.join(root, file), `export async function f() {\n${body.join('\n')}\n}\n`)
    }
    expect(findDroppedReadErrors(root)).toEqual(
      [
        'app/(auth)/auth/callback/route.ts',
        'app/api/wiki/route.ts',
        'app/wiki/[token]/page.tsx',
        'extensions/general/wiki/links.ts',
        'lib/wiki/links.ts',
      ].flatMap((file) => [2, 3, 4, 5, 6].map((line) => ({ file, line }))),
    )
  })

  it('scans the money, filing, import and commerce paths and their routes only, skipping tests and generated files', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dropped-read-error-'))
    tempDirs.push(root)
    const source = `export async function f() {\n  const { data } = await ${READ}\n  return data\n}\n`
    for (const file of [
      'lib/invoices/a.ts',
      'lib/core/bookkeeping/b.ts',
      'app/api/transactions/[id]/book/route.ts',
      'app/api/v1/companies/[companyId]/journal-entries/route.ts',
      'lib/payments/orders/e.ts',
      'app/api/payments/orders/route.ts',
      'app/api/skatteverket/tax-payments/[period]/route.ts',
      'app/api/v1/companies/[companyId]/payment-orders/route.ts',
      // The filing, import and commerce paths.
      'extensions/general/skatteverket/lib/f.ts',
      'extensions/general/mcp-server/tools/g.ts',
      'extensions/general/arcim-migration/lib/k.ts',
      'extensions/general/bolagsverket/lib/m.ts',
      'extensions/general/cloud-backup/lib/n.ts',
      'extensions/general/whatsapp-inbox/lib/o.ts',
      'lib/providers/l.ts',
      'lib/webshop-orders/h.ts',
      'app/api/pos-sales/days/route.ts',
      'app/api/reports/vat-declaration/route.ts',
      'lib/events/handlers/i.ts',
      // Not a money path, a test, a generated file.
      'extensions/general/wiki/j.ts',
      'app/api/reports/income-statement/route.ts',
      'lib/events/bus.ts',
      'lib/core/documents/c.ts',
      'lib/wiki/d.ts',
      'app/api/wiki/route.ts',
      'lib/invoices/__tests__/a.test.ts',
      'lib/invoices/a.test.ts',
    ]) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true })
      fs.writeFileSync(path.join(root, file), source)
    }
    fs.writeFileSync(path.join(root, 'lib/invoices/generated.ts'), `// AUTO-GENERATED\n${source}`)

    expect(findDroppedReadErrors(root)).toEqual([
      { file: 'app/api/payments/orders/route.ts', line: 2 },
      { file: 'app/api/pos-sales/days/route.ts', line: 2 },
      { file: 'app/api/reports/vat-declaration/route.ts', line: 2 },
      { file: 'app/api/skatteverket/tax-payments/[period]/route.ts', line: 2 },
      { file: 'app/api/transactions/[id]/book/route.ts', line: 2 },
      { file: 'app/api/v1/companies/[companyId]/journal-entries/route.ts', line: 2 },
      { file: 'app/api/v1/companies/[companyId]/payment-orders/route.ts', line: 2 },
      { file: 'extensions/general/arcim-migration/lib/k.ts', line: 2 },
      { file: 'extensions/general/bolagsverket/lib/m.ts', line: 2 },
      { file: 'extensions/general/cloud-backup/lib/n.ts', line: 2 },
      { file: 'extensions/general/mcp-server/tools/g.ts', line: 2 },
      { file: 'extensions/general/skatteverket/lib/f.ts', line: 2 },
      { file: 'extensions/general/whatsapp-inbox/lib/o.ts', line: 2 },
      { file: 'lib/core/bookkeeping/b.ts', line: 2 },
      { file: 'lib/events/handlers/i.ts', line: 2 },
      { file: 'lib/invoices/a.ts', line: 2 },
      { file: 'lib/payments/orders/e.ts', line: 2 },
      { file: 'lib/providers/l.ts', line: 2 },
      { file: 'lib/webshop-orders/h.ts', line: 2 },
    ])
  })
})
