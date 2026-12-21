#!/usr/bin/env bash
# Interleaved A/B measurement of two builds on the same local stack
# (README.md in this folder): A, B, A, B, so whatever else the machine does
# lands on both sides. Run from the checkout that holds the plan; each build
# is a checkout with its own `npm run build` and the stack's files
# (.env.production.local, .local/state.json).
#
#   bash scripts/perf/load/ab.sh <label> <dir-a> <dir-b> [endpoints] [phases]
#
# endpoints: a comma list for the solo phase (default: every endpoint);
# phases: solo,mixed (default). The mixed phase always runs every endpoint.
# Results: .local/load/results/<label>-{a1,b1,a2,b2}-{solo,mixed}.json, then
# compare.ts ab prints the verdict per endpoint.
set -euo pipefail

label="$1"; dir_a="$2"; dir_b="$3"; only="${4:-}"; phases="${5:-solo,mixed}"
here="$(pwd)"
SOLO_RATE="${SOLO_RATE:-4}"; SOLO_SECONDS="${SOLO_SECONDS:-90}"
MIXED_RATE="${MIXED_RATE:-12}"; MIXED_SECONDS="${MIXED_SECONDS:-180}"

segment() {
  local side="$1" round="$2" phase="$3" dir
  if [ "$side" = a ]; then dir="$dir_a"; else dir="$dir_b"; fi
  (cd "$dir" && bash scripts/perf/load/server.sh start > /dev/null)
  echo "-- ${side}${round} ${phase} ($(cd "$dir" && git log --oneline -1 | cut -c1-60)), load $(sysctl -n vm.loadavg 2>/dev/null || uptime)"
  local args=(--label "${label}-${side}${round}-${phase}" --phases "$phase"
    --solo-rate "$SOLO_RATE" --solo-seconds "$SOLO_SECONDS" --mixed-rate "$MIXED_RATE" --mixed-seconds "$MIXED_SECONDS")
  if [ "$phase" = solo ] && [ -n "$only" ]; then args+=(--only "$only"); fi
  (cd "$here" && npx tsx scripts/perf/load/run.ts "${args[@]}" > /dev/null)
  (cd "$dir" && bash scripts/perf/load/server.sh stop > /dev/null)
}

for phase in ${phases//,/ }; do
  for round in 1 2; do
    segment a "$round" "$phase"
    segment b "$round" "$phase"
  done
  r=".local/load/results/${label}"
  echo
  echo "== ${phase}"
  npx tsx scripts/perf/load/compare.ts ab "${r}-a1-${phase}.json,${r}-a2-${phase}.json" "${r}-b1-${phase}.json,${r}-b2-${phase}.json" || true
done
