import { defineConfig } from 'vitest/config'
import path from 'path'
import { workerCount } from './tests/pg/parallel'

const alias = {
  '@/tests': path.resolve(__dirname, 'tests'),
  '@/scripts': path.resolve(__dirname, 'scripts'),
  '@': path.resolve(__dirname, 'src'),
  // The connect contract is consumed from source in-repo (published separately).
  '@accounted/connect-contract': path.resolve(__dirname, 'packages/connect-contract/src/index.ts'),
  // `server-only` is a build-time guard whose real entry point always throws;
  // Next.js swaps it out during bundling, Vitest cannot. Without this stub any
  // test that transitively imports a server-only module fails at import time.
  'server-only': path.resolve(__dirname, 'tests/stubs/server-only.ts'),
}

const unitProject = {
  resolve: { alias },
  test: {
    name: 'unit',
    globals: true,
    environment: 'node' as const,
    include: ['**/*.test.ts'],
    // `.claude/worktrees/*` are ephemeral agent checkouts whose `@/*` imports
    // resolve back to this root: never part of the suite.
    // Two additions to the exclude list, both learned the hard way:
    //   * `*.tool.test.ts` also matches `**/*.test.ts`, so without it the unit
    //     project runs the PostgREST suite with no stack up.
    //   * `.next/standalone` is a traced COPY of the repo left by a local
    //     build, so `npm run build && npm test` collects those files a second
    //     time. Only two match here today, but the duplication is silent and
    //     grows with the build's tracing.
    exclude: [
      '**/node_modules/**',
      '**/*.pg.test.ts',
      '**/*.tool.test.ts',
      '**/*.sim.test.ts',
      '**/*.k3sim.test.ts',
      '**/.claude/**',
      '**/.next/**',
      '**/.e2e/**',
    ],
    // A worker process runs many files in turn; isolate-modules.ts resets
    // the modules, mocks, globals and environment before each one (see
    // there). `npm test` also shuffles the files (Vitest prints the seed), so
    // state one file leaves behind for another shows up; a project cannot
    // set that itself, and pg-real and tool-pg must not be shuffled.
    isolate: false,
    // The limit is there to end a hang, not to time a test: now and then a CI
    // runner is many times slower than the rest. A test it cuts off also goes
    // on running, beside the files its worker runs next.
    testTimeout: 30000,
    // SWR keeps its cache and the reads on their way in its own module. Run
    // through Vite it is evaluated again for every file, like the app's own.
    server: { deps: { inline: ['swr'] } },
    setupFiles: ['tests/unit/isolate-modules.ts', 'tests/unit/setup.ts'],
  },
}

const pgRealWorkers = workerCount()

const pgRealProject = {
  resolve: { alias },
  test: {
    name: 'pg-real',
    globals: true,
    environment: 'node' as const,
    include: ['**/*.pg.test.ts'],
    // `.next/standalone` holds a traced copy of these files after a local
    // build; 128 of them match this project's glob.
    exclude: ['**/node_modules/**', '**/.claude/**', '**/.next/**', '**/.e2e/**'],
    // worker-database.ts first: it decides which database setup.ts opens.
    setupFiles: ['tests/pg/worker-database.ts', 'tests/pg/setup.ts'],
    globalSetup: ['tests/pg/global-setup.ts'],
    // The files commit rows, so each needs a database to itself: one file at
    // a time, or with PG_REAL_WORKERS set, one worker per copy of the
    // database (tests/pg/parallel.ts).
    fileParallelism: pgRealWorkers > 0,
    // Side by side every test waits longer for the server and the processor,
    // so the limits double: they are there to end a hang, not to time a test.
    ...(pgRealWorkers > 0 ? { maxWorkers: pgRealWorkers, testTimeout: 30000, hookTimeout: 20000 } : { testTimeout: 15000 }),

  },
}

// MCP tools queried through a REAL supabase-js client against a REAL
// PostgREST. Separate from pg-real because that project holds a `pg` Pool and
// writes SQL, which cannot see the half of a tool that PostgREST resolves: the
// `.select()` column strings, the resource embeds, the or=(...) grammar.
const toolPgProject = {
  resolve: { alias },
  test: {
    name: 'tool-pg',
    globals: true,
    environment: 'node' as const,
    include: ['**/*.tool.test.ts'],
    // See the unit project's note: `.next/standalone` is a build artifact that
    // would otherwise be collected as a second copy of this suite.
    exclude: ['**/node_modules/**', '**/.claude/**', '**/.next/**', '**/.e2e/**'],
    setupFiles: ['tests/tool-pg/setup.ts'],
    // The suite shares one database; parallel files would race on seeded rows.
    fileParallelism: false,
    testTimeout: 30000,
  },
}

// Reports judged against the simulated company: reads a company `npm run
// sim:build` put in the tool-pg stack, never writes. See tests/sim/.
const simProject = {
  resolve: { alias },
  test: {
    name: 'sim',
    globals: true,
    environment: 'node' as const,
    include: ['**/*.sim.test.ts'],
    exclude: ['**/node_modules/**', '**/.claude/**', '**/.next/**', '**/.e2e/**'],
    setupFiles: ['tests/sim/setup.ts'],
    fileParallelism: false,
    testTimeout: 60000,
  },
}

// The K3 case's årsredovisning files judged against its own answer key: reads
// what `npm run sim:build -- --k3` wrote. See tests/sim/k3/README.md.
const simK3Project = {
  resolve: { alias },
  test: {
    name: 'sim-k3',
    globals: true,
    environment: 'node' as const,
    include: ['**/*.k3sim.test.ts'],
    exclude: ['**/node_modules/**', '**/.claude/**', '**/.next/**'],
    setupFiles: ['tests/sim/k3/setup.ts'],
    fileParallelism: false,
    testTimeout: 60000,
  },
}

// Only register the pg-real project when DATABASE_URL is set. Local devs
// running a bare `vitest run` would otherwise hit the schema sanity check
// against a non-existent DB. `npm run test:pg` is the opt-in entry point, and
// `npm run test:tools`, `npm run test:sim` and `npm run test:sim:k3` are the
// equivalents for tool-pg, the simulated company and its K3 case.
const projects = [
  unitProject,
  ...(process.env.DATABASE_URL ? [pgRealProject] : []),
  ...(process.env.TOOL_PG_REST_URL ? [toolPgProject] : []),
  ...(process.env.SIM_TESTS ? [simProject] : []),
  ...(process.env.SIM_K3_TESTS ? [simK3Project] : []),
]

export default defineConfig({
  resolve: { alias },
  test: {
    globals: true,
    environment: 'node',
    projects,
  },
})
