/**
 * Every write that stages a proposal (an insert into pending_operations) or
 * ends one (a terminal status) sends its event (../events.ts). A receiver
 * waits on those events instead of polling, so a write that forgets its own
 * leaves it waiting for good, and nothing else would show it.
 *
 * Read from the source: a file calls emitProposalsCreated at least once per
 * insert and emitProposalsResolved at least once per terminal write, or is
 * listed in NO_EVENT with why.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { describe, expect, it } from 'vitest'

const ROOT = join(__dirname, '..', '..', '..', '..')
const SRC = join(ROOT, 'src')
const MIGRATIONS = join(ROOT, 'supabase', 'migrations')

/** Files that stage or end proposals and rightly send nothing. */
const NO_EVENT: Record<string, string> = {
  'lib/sandbox/seed/seed-company.ts': 'example proposals in a throwaway sandbox company or a byrå test client, seeded as it is created',
}

/** The SQL functions that insert a proposal: whoever calls one sends its event. */
const STAGING_RPCS = ['stage_company_suggestion']

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) return name === '__tests__' ? [] : sourceFiles(path)
    return /\.tsx?$/.test(name) ? [path] : []
  })
}

/** The argument of the call whose opening parenthesis ends at `from`. */
function argumentAt(source: string, from: number): string {
  let depth = 1
  let end = from
  while (depth > 0 && end < source.length) {
    if (source[end] === '(') depth += 1
    if (source[end] === ')') depth -= 1
    end += 1
  }
  return source.slice(from, end - 1).trim()
}

/** Whether an UPDATE's payload ends the proposal. One the scan cannot read (a variable, a spread) counts as if it did. */
function endsProposal(payload: string): boolean {
  if (/\bstatus:\s*'(pending|committing)'/.test(payload)) return false
  return /\bstatus\b/.test(payload) || !payload.startsWith('{') || payload.includes('...')
}

function writesIn(source: string): { inserts: number; ends: number } {
  const writes = { inserts: 0, ends: 0 }
  for (const match of source.matchAll(/\.from\(\s*['"`]pending_operations['"`]\s*\)\s*\.(insert|upsert|update)\(/g)) {
    if (match[1] !== 'update') writes.inserts += 1
    else if (endsProposal(argumentAt(source, match.index + match[0].length))) writes.ends += 1
  }
  for (const match of source.matchAll(/\.rpc\(\s*['"`](\w+)['"`]/g)) {
    if (STAGING_RPCS.includes(match[1])) writes.inserts += 1
  }
  return writes
}

const count = (source: string, call: string): number => source.split(`${call}(`).length - 1

const sites = sourceFiles(SRC)
  .map((path) => ({ file: relative(SRC, path).split(sep).join('/'), source: readFileSync(path, 'utf8') }))
  .map(({ file, source }) => ({ file, source, ...writesIn(source) }))
  .filter((site) => site.inserts + site.ends > 0)

describe('the writes of pending_operations', () => {
  it('send an event for every proposal they stage or end', () => {
    const silent = sites
      .filter(({ file }) => !(file in NO_EVENT))
      .filter(({ source, inserts, ends }) => count(source, 'emitProposalsCreated') < inserts || count(source, 'emitProposalsResolved') < ends)
      .map(({ file, inserts, ends }) => `${file}: ${inserts} insert(s), ${ends} terminal write(s)`)
    expect(
      silent,
      'call emitProposalsCreated / emitProposalsResolved (lib/pending-operations/events.ts) after the write, with the rows it changed, or list the file in NO_EVENT with why',
    ).toEqual([])
  })

  it('are found: the scan sees the staging and closing doors it is there to guard', () => {
    const files = sites.map(({ file }) => file)
    expect(files).toEqual(
      expect.arrayContaining([
        'extensions/general/mcp-server/server.ts',
        'lib/pending-operations/stage.ts',
        'lib/pending-operations/commit.ts',
        'lib/pending-operations/reject.ts',
        'lib/suggestions/stage.ts',
      ]),
    )
    expect(Object.keys(NO_EVENT).filter((file) => !files.includes(file)), 'take these off NO_EVENT').toEqual([])
  })

  it('in SQL are the functions whose callers send the event', () => {
    const staging = new Set<string>()
    for (const name of readdirSync(MIGRATIONS)) {
      const sql = readFileSync(join(MIGRATIONS, name), 'utf8')
      for (const match of sql.matchAll(/insert\s+into\s+(?:public\.)?pending_operations\b/gi)) {
        const functions = [...sql.slice(0, match.index).matchAll(/create\s+(?:or\s+replace\s+)?function\s+(?:public\.)?(\w+)/gi)]
        staging.add(functions.at(-1)?.[1] ?? name)
      }
    }
    expect([...staging], 'send pending_operation.created where the function is called, and name it in STAGING_RPCS').toEqual(STAGING_RPCS)
    // Every migration is read: seconds on a loaded machine.
  }, 60_000)
})
