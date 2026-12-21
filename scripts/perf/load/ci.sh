#!/usr/bin/env bash
# The API load test and contract lock for a pull request (README.md in this
# folder; the "API load test" workflow runs it). From the pull request's
# checkout, with the base commit's checkout at $BASE_DIR, both with
# node_modules installed:
#
#   BASE_DIR=../base bash scripts/perf/load/ci.sh
#
# 1. A local stack (local:up --no-app), Prestanda AB from the report
#    benchmark at a CI size, production's Postgres settings, the test users.
# 2. The base commit's build: the plan, the contract recorded on it, load run A.
# 3. The pull request's build: the contract verified, load run B.
# 4. The base build again: load run C. A and C give the noise floor on this
#    machine; the pull request fails when an endpoint's p99 or p95 got worse
#    than both A and C by more than that floor and by more than 25 %
#    (compare.ts check), or when the contract does not hold.
#
# Everything stays on the runner: the stack, the keys and the results are
# throwaway, and every URL must be local (stack.ts, run.ts).
set -euo pipefail

: "${BASE_DIR:?BASE_DIR must point at the checkout of the base commit}"
HEAD_DIR="$(pwd)"
BASE_DIR="$(cd "$BASE_DIR" && pwd)"
OUT="$HEAD_DIR/.local/load"
MIXED_SECONDS="${MIXED_SECONDS:-240}"
MIXED_RATE="${MIXED_RATE:-30}"
MIXED_FLOOR="${MIXED_FLOOR:-0.02}"
SEED_ARGS="${SEED_ARGS:--v per_year=20000 -v bg_tenants=2}"

step() {
  local now
  now=$(date -u +%H:%M:%S)
  echo
  echo "== $* at $now"
}

step "local stack"
npm run local:up -- --sim --no-app
project=$(node -e "console.log(require('./.local/state.json').projectId)")
db="supabase_db_${project}"

step "Prestanda AB (${SEED_ARGS})"
docker cp scripts/perf/bench "$db:/tmp/bench"
# shellcheck disable=SC2086
docker exec -w /tmp/bench "$db" psql -X -q -v ON_ERROR_STOP=1 -U supabase_admin -d postgres $SEED_ARGS -f seed.sql > /dev/null
# Production's work_mem; shared_buffers below production's 2 GB: the runner
# also holds two production builds (about 9 GB at peak), and the comparison
# is base against pull request on the same settings.
docker exec "$db" psql -X -q -U supabase_admin -d postgres \
  -c "ALTER SYSTEM SET shared_buffers='${PG_SHARED_BUFFERS:-1GB}'" -c "ALTER SYSTEM SET work_mem='12MB'" \
  -c "ALTER SYSTEM SET effective_cache_size='4GB'" -c "ALTER SYSTEM SET dynamic_shared_memory_type='mmap'"
docker restart "$db" > /dev/null
for _ in $(seq 1 60); do docker exec "$db" pg_isready -U postgres > /dev/null 2>&1 && break; sleep 1; done
npx tsx scripts/perf/load/prepare.ts

# Both checkouts run against the same stack with the same keys.
cp .env.development.local .env.production.local
for file in .env.development.local .env.production.local; do cp "$file" "$BASE_DIR/$file"; done
mkdir -p "$BASE_DIR/.local/load"
cp .local/state.json "$BASE_DIR/.local/state.json"
# The base runs the pull request's load scripts: the same instrument for both.
rm -rf "$BASE_DIR/scripts/perf/load"
cp -R scripts/perf/load "$BASE_DIR/scripts/perf/load"

build() {
  (cd "$1" && SKIP_BUILD_TYPECHECK=1 NEXT_TELEMETRY_DISABLED=1 npm run build > "$OUT/build-$2.log" 2>&1) \
    || { tail -50 "$OUT/build-$2.log"; exit 1; }
}
serve() { (cd "$1" && bash scripts/perf/load/server.sh start); }
stop() { (cd "$1" && bash scripts/perf/load/server.sh stop); }
load() {
  npx tsx scripts/perf/load/run.ts --label "$1" --phases mixed \
    --mixed-rate "$MIXED_RATE" --mixed-seconds "$MIXED_SECONDS" --mixed-floor "$MIXED_FLOOR"
}

step "base build"
build "$BASE_DIR" base
serve "$BASE_DIR"
npx tsx scripts/perf/load/plan.ts
npx tsx scripts/perf/load/contract.ts record
step "load run A (base)"
load base-a
stop "$BASE_DIR"

step "pull request build"
build "$HEAD_DIR" head
serve "$HEAD_DIR"
step "contract lock"
contract=0
npx tsx scripts/perf/load/contract.ts verify || contract=1
step "load run B (pull request)"
load head
stop "$HEAD_DIR"

step "load run C (base again)"
serve "$BASE_DIR"
load base-c
stop "$BASE_DIR"

step "compare"
npx tsx scripts/perf/load/compare.ts noise "$OUT/results/base-a.json" "$OUT/results/base-c.json" --out "$OUT/noise.json"
regressed=0
# Each endpoint against the worse of the two base runs: worse than both by
# more than the floor is a regression, not one slow base run.
npx tsx scripts/perf/load/compare.ts check "$OUT/results/base-a.json,$OUT/results/base-c.json" "$OUT/results/head.json" \
  --noise "$OUT/noise.json" || regressed=1

if [ "$contract" = 1 ]; then echo "The contract lock does not hold: the pull request changes what an endpoint answers."; fi
if [ "$regressed" = 1 ]; then echo "An endpoint's p99 or p95 got worse than both base runs by more than the noise floor and by more than 25 %."; fi
exit $(( contract || regressed ))
