# API load test and contract lock (`scripts/perf/load`)

Why this exists: the hot API endpoints (the MCP endpoint, the session routes the app polls, the v1 reads) are judged by p99 and p95, and a change made for speed must not change what any of them answers. This folder is the instrument for both: a k6 load test against a production build on a local stack, and a contract lock that snapshots every planned request's answer. Results and the decisions they led to are in [`PERF.md`](../../../PERF.md).

Never against production, and never anything that writes, charges or emails: every URL must be on this machine (`stack.ts`, `run.ts`), and the test users' API keys hold read scopes only.

## The setup, once per stack

```bash
git worktree add ../wt/perf origin/main && cd ../wt/perf && npm ci
npm run local:up -- --sim                      # local Supabase, user B and the simulated company
npm run local:down                             # not now: only when you are done
# Prestanda AB (150 000 verifikat) and six background tenants, as the report benchmark builds them:
docker cp scripts/perf/bench supabase_db_<project>:/tmp/bench
docker exec -w /tmp/bench supabase_db_<project> psql -X -q -v ON_ERROR_STOP=1 -U supabase_admin -f seed.sql
# Production's compute settings (Supabase Large), then restart the db container:
#   ALTER SYSTEM SET shared_buffers='2GB'; work_mem='12MB'; effective_cache_size='6GB'
npx tsx scripts/perf/load/prepare.ts           # users A and B, read-only keys, open inbox items
cp .env.development.local .env.production.local
SKIP_BUILD_TYPECHECK=1 npm run build           # the production build that is measured
bash scripts/perf/load/server.sh start         # next start on the stack's app port
npx tsx scripts/perf/load/plan.ts              # every endpoint's requests (.local/load/plan.json)
npx tsx scripts/perf/load/contract.ts record   # once, on the code before any change
```

`local:up` refuses a checkout with `.env.local` (production keys); `server.sh` refuses one too, and needs `.env.production.local` to carry the local stack's keys.

## The endpoints

`plan.ts` names them, each with its share of production's traffic (Vercel invocations, the week to 2026-12-21): the MCP endpoint split into `initialize`, `tools/list` and the most called read tools; the session routes the app polls (`/api/worklist/badges`, `/api/auth/heartbeat`, ...); the v1 reads integrations make. Each has many different requests (ids, date ranges, filters, both users), so a cache cannot win by repetition. User A owns Prestanda AB, the shape of the largest companies; user B has two companies (MCP answers in multi-company mode), one of them three years of books built through the MCP tools.

## Production's round trip

A call from a Vercel function to Supabase costs about 25 ms (one RPC: the route wrapper's `companyMs` p50; Supabase's edge logs put 2 ms of it in PostgREST and the database). On the local stack it costs 1 to 3 ms, which would hide what production pays for every round trip a request waits on in sequence. `server.sh` therefore adds `LOAD_UPSTREAM_DELAY_MS` (default 20) before every call to Supabase (`trace-preload.mjs`). With it, the local medians land near production's p50 for most endpoints.

## Measuring

```bash
npx tsx scripts/perf/load/run.ts --label base-1 --solo-rate 8 --solo-seconds 60 --mixed-rate 30 --mixed-seconds 300
npx tsx scripts/perf/load/run.ts --label base-2 ...                         # the same code again
npx tsx scripts/perf/load/compare.ts noise .local/load/results/base-1.json .local/load/results/base-2.json --out .local/load/noise.json
# after a change: build, restart the server, then
npx tsx scripts/perf/load/contract.ts verify                                # must hold
npx tsx scripts/perf/load/run.ts --label fix-1 ...
npx tsx scripts/perf/load/compare.ts check .local/load/results/base-2.json .local/load/results/fix-1.json --noise .local/load/noise.json
```

Two phases: `solo` runs each endpoint alone at a fixed arrival rate, one after another; `mixed` runs all of them at once, the rate shared by each endpoint's production weight (with a floor, so every endpoint gets samples). k6 reports p50, p95, p99, max and errors per endpoint and for the mixed phase as a whole. An error is a non-2xx answer, a timeout, or a JSON-RPC error or tool result marked `isError`.

The noise floor is the gap between two runs of the same code, per endpoint. A change is kept only when the endpoint it targets improves its p99 by more than 5 % and more than its noise floor, and no other endpoint gets worse beyond its own.

## Tracing

`bash scripts/perf/load/server.sh start --trace <file>` writes, for every request, each outbound call (PostgREST, GoTrue) with its start offset and time to headers. Sequential calls ("waves") are what production pays about 25 ms each for. Trace in a run of its own: measure without it.

## The contract lock

`contract.ts record` sends every planned request as its owner, as the other user, without credentials, and the plan's malformed requests, twice, and keeps the status, the meaningful headers (`content-type`, `cache-control`, `www-authenticate`, the active-company header, ...), the names and flags of cookies set and the body (JSON parsed, including the JSON inside MCP tool results). Values that differed between the two passes (request ids, `computed_at`, the heartbeat's clock) are the only ones `verify` ignores; object key order is ignored, array order is not. Record once, before the change, and never again to make a failure go away. Answers that depend on the date hold within a day: record and verify on the same day.

## In CI

`.github/workflows/perf-load.yml` runs `ci.sh` on a pull request labelled `perf:load-test` (and on every later push to it), or by hand with `gh workflow run perf-load.yml`. It builds the base commit and the pull request on one runner, records the contract on the base and verifies it on the pull request, and runs the load test on the base, the pull request and the base again. It fails when the contract does not hold or an endpoint got worse than both base runs by more than their gap and more than 25 % (`compare.ts check --min`). The results are the run's `api-load-test` artifact.
