# API performance: hot endpoints under load (December 2026)

What was measured, what was changed and kept, what failed, and what waits for a decision. The instrument is [`scripts/perf/load`](scripts/perf/load/README.md): a k6 load test against a production build on a local stack, and a contract lock that every change is checked against. Scored by p99 and p95, never averages.

## Summary

- **Where the time goes.** The hot endpoints spend their time waiting on round trips to Supabase in sequence, not in the database: a call costs about 25 ms from a production function and the database's share of it is about 2 ms (Supabase's edge logs). An MCP tool call waits on 3 such calls before the tool runs; the slow endpoints wait on 7 to 22 (`v1 reconciliation/accounts` 22, `gnubok_get_agent_briefing` 21, `gnubok_query_journal` 16 for a month and many more for a year, `gnubok_get_general_ledger` 12).
- **Kept: one change.** `fetchIssueReceivables` read its batches one after another (a dozen round trips in a row for a company with a few thousand documents, in the reconciliation overview and the agent briefing); it now keeps six in flight. `gnubok_get_agent_briefing` p99 1 805 to 1 145 ms in clean local rounds and 3 008 to 1 968 ms on the CI runner; `v1.reconciliation_accounts` p99 674 to 603 ms locally, 2 005 to 1 867 ms on CI with p95 flat. Nothing got worse beyond its noise floor on the CI runner, and the contract held there too.
- **Kept next: five more changes of the same kind** (independent reads side by side), measured together by the CI job: the targeted endpoints' p50 fell 11 to 37 % (`v1.invoices` 452 to 327 ms, `v1.reconciliation_accounts` 651 to 415 ms) and their p95 19 to 40 %, against 2 % and 21 % for the endpoints they cannot reach; p99 fell too but by no more than the controls'. The contract held. Two more were left out (below).
- **Found on the way.** The briefing is CPU-bound in Node (about 270 ms of work after its last read, and 8 a second saturate one server process); the report benchmark's nightly job has failed since `employees.specification_number` became NOT NULL (its seed is fixed here); `GET /api/bookkeeping/journal-entries?date_from=never` answered 500 where it should answer 400 (fixed in #5707); under database saturation the API key check fails closed and answers 401, which an MCP client reads as a dead token.
- **The largest gains need your decision**: structural changes S1 to S9 below, led by fewer gateway round trips per request.

## How this was measured

- **What runs**: `next build` of this branch (Next.js 16.4.6, Node 24, `next start`) against a local Supabase stack (`npm run local:up -- --sim`, Postgres 17 at production's compute settings: `shared_buffers` 2 GB, `work_mem` 12 MB). Never production, never anything that writes, charges or emails: the test keys hold read scopes only, and every URL must be on the machine.
- **Data**: Prestanda AB from the report benchmark (150 000 verifikat over 2024 to 2026, about 455 000 lines, invoices, supplier invoices, bank lines, payroll, storno chains: the shape of the largest companies) with six background tenants; the simulated company (three years of books built through the MCP tools) and a second company for user B; 160 and 40 open inbox items.
- **Production's round trip**: a call from a Vercel function to Supabase costs about 25 ms in production (one RPC: the route wrapper's `companyMs` p50; Supabase's edge logs put about 2 ms of it in PostgREST and the database, about 9 ms in its gateway, the rest between the function and the gateway). Locally it costs 1 to 3 ms, which would hide the main cost, so the server adds 20 ms before every call to Supabase. With it, local medians land near production's p50: v1 journal entry 166 against 170 ms, document 132 against 146 ms, customer 93 against 97 ms.
- **Endpoints**: production's hottest by Vercel invocations over the week to 2026-12-21, read paths only: the MCP endpoint (by far the busiest) split into `initialize`, `tools/list` and the 16 tools agents call most; the session routes the app polls; the v1 reads integrations make. 35 endpoints, 1 638 distinct requests (ids, dates, filters, two users), so no cache wins by repetition.
- **Load**: k6, fixed arrival rate. Solo: each endpoint alone. Mixed: all at once, shared by production weight.
- **Contract lock**: 4 945 probes (every planned request as its owner, as the other user and without credentials, and malformed requests), recorded twice on the unchanged code; only values that differed between the two passes are ignored (request ids, `computed_at`, the heartbeat's clock). It held for the kept change, also with a mixed load running against the server.

## Before: two runs of the unchanged code

Solo at 8 requests a second for 60 s (480 samples), mixed at 30 a second for 5 minutes. In milliseconds; "gap" is the relative difference between the two runs' p99, the noise floor.

| Endpoint | p50 run 1 / 2 | p95 run 1 / 2 | p99 run 1 / 2 | gap |
|---|---|---|---|---|
| `mcp.initialize` | 32 / 32 | 39 / 38 | 41 / 43 | 4 % |
| `mcp.tools_list` | 53 / 59 | 56 / 72 | 57 / 75 | 31 % |
| `mcp.query_journal` | 486 / 479 | 1 757 / 1 451 | 4 623 / 4 534 | 2 % |
| `mcp.list_pending_operations` | 91 / 93 | 104 / 98 | 107 / 99 | 8 % |
| `mcp.search_tools` | 54 / 54 | 58 / 67 | 59 / 72 | 23 % |
| `mcp.get_record` | 198 / 187 | 297 / 274 | 344 / 321 | 7 % |
| `mcp.get_transaction` | 149 / 140 | 163 / 167 | 165 / 189 | 14 % |
| `mcp.list_uncategorized_transactions` | 102 / 107 | 200 / 223 | 208 / 307 | 47 % |
| `mcp.get_inbox_item` | 185 / 178 | 205 / 187 | 211 / 203 | 4 % |
| `mcp.list_inbox_items` | 92 / 86 | 101 / 101 | 104 / 106 | 2 % |
| `mcp.search_records` | 145 / 143 | 217 / 226 | 233 / 237 | 2 % |
| `mcp.list_supplier_invoices` | 164 / 148 | 185 / 176 | 265 / 243 | 9 % |
| `mcp.list_invoices` | 216 / 202 | 274 / 261 | 285 / 284 | 0 % |
| `mcp.get_reconciliation_status` | 286 / 288 | 458 / 436 | 567 / 493 | 15 % |
| `mcp.list_reconciliation_items` | 53 / 53 | 68 / 59 | 318 / 378 | 19 % |
| `mcp.get_general_ledger` (saturated) | 410 / 3 328 | 2 230 / 30 003 | 2 499 / 30 005 | 1 101 % |
| `mcp.get_agent_briefing` (saturated) | 9 638 / 18 976 | 17 153 / 26 442 | 21 078 / 27 786 | 32 % |
| `mcp.get_income_statement` | 230 / 239 | 277 / 6 010 | 2 054 / 9 347 | 355 % |
| `session.worklist_badges` | 73 / 69 | 117 / 170 | 146 / 229 | 57 % |
| `session.heartbeat` | 10 / 11 | 72 / 189 | 89 / 406 | 356 % |
| `session.company_current` | 86 / 90 | 119 / 124 | 140 / 148 | 6 % |
| `session.sie_holds` | 64 / 66 | 111 / 115 | 135 / 138 | 2 % |
| `session.pending_operations` | 95 / 93 | 148 / 144 | 164 / 165 | 0 % |
| `session.journal_entries` | 125 / 130 | 279 / 286 | 1 084 / 1 059 | 2 % |
| `v1.supplier_invoices` | 154 / 166 | 198 / 206 | 211 / 214 | 1 % |
| `v1.reconciliation_accounts` | 529 / 528 | 605 / 602 | 630 / 638 | 1 % |
| `v1.journal_entry` | 158 / 153 | 223 / 213 | 229 / 224 | 2 % |
| `v1.document` | 124 / 123 | 155 / 154 | 163 / 162 | 0 % |
| `v1.inbox_items` | 84 / 97 | 104 / 103 | 107 / 104 | 2 % |
| `v1.customer` | 81 / 94 | 100 / 100 | 102 / 101 | 1 % |
| `v1.transactions` | 113 / 129 | 148 / 161 | 169 / 178 | 5 % |
| `v1.invoices` | 222 / 227 | 286 / 273 | 359 / 294 | 22 % |
| `v1.reconciliation_items` | 59 / 60 | 82 / 69 | 738 / 337 | 119 % |
| `v1.pending_operations` | 87 / 81 | 106 / 94 | 128 / 98 | 30 % |
| `v1.companies` | 89 / 80 | 117 / 95 | 159 / 97 | 63 % |
| **mixed, all together** | 58 / 82 | 468 / 1 008 | 988 / 2 252 | 128 % |

The mixed phase's per-endpoint numbers are in `.local/load/results/` of the run; they are not shown because run 2's mixed phase degraded from its 50th second on, when another workload on the machine took the CPU (server-side durations, 10-second buckets: p95 about 500 ms before, 1 100 to 1 900 ms after), so the gap between the runs measures the machine, not the code.

Production for comparison (Vercel, the same week, response time p50 / p99): the MCP route 110 / 2 029 ms (POST), `/api/worklist/badges` 123 / 573, `/api/auth/heartbeat` 10 / 196, v1 supplier invoices 106 / 1 121, v1 reconciliation accounts 401 / 969, v1 journal entry 170 / 466, v1 invoices 245 / 801. PostHog's tool timings: `gnubok_query_journal` p99 3.9 s, `gnubok_get_agent_briefing` 3.3 s, `gnubok_get_reconciliation_status` 2.3 s, `gnubok_get_general_ledger` 1.9 s.

## Where each millisecond of the p99 goes

From a trace of every planned request (each outbound call with its start and time to headers; `server.sh start --trace`). "Waves": calls the request waits on one after another.

| Endpoint | Calls | Waves | The biggest item |
|---|---|---|---|
| `v1.reconciliation_accounts` | 43 | 22 | `invoice_issue_receivable_sek` 12 times in a row (one batch of 200 invoices each), then the vacation liability: booked specification and computed valuation one after the other, about 8 more |
| `mcp.get_agent_briefing` | 81 | 21 | the same 12 receivable batches; then about 270 ms of CPU after the last read |
| `mcp.query_journal` | 53 (month) | 16 | the lines of the matching verifikat in chunks of 100 ids, 5 at a time, batch after batch; a year is about 500 chunks |
| `mcp.get_general_ledger` | 21 | 12 | every account page of the range is read (45 for 1000 to 1999, a month), 3 at a time, whatever `limit` asks |
| `mcp.get_record` (verifikat) | 18 | 7 | the documents read one after another; decision receipts, links and the rättelse log waiting behind them |
| `v1.invoices`, `mcp.list_invoices` | 8 to 9 | 7 to 8 | amount to pay, payment reference (company settings, then the invoices' facts) and reminders one after another, then the register coverage |
| `mcp.get_reconciliation_status` | 8 | 7 | `get_bank_reconciliation_facts`: 200 to 470 ms in the database |
| `v1.supplier_invoices` | 7 | 6 | the payment file, payment order and provider handoff reads, one after another |
| `v1.journal_entry` | 11 | 5 | the decision receipts, then the links |
| `session.journal_entries` | 3 | 3 | `ilike` on `description` with no index that serves it (268 ms) |
| every MCP tool call | | 3 | key validation with its connection limits, then the caller's membership, then the tool |
| every session API route | | 2 | `resolve_active_company`, then the handler (with a browser's cookies the proxy made no call to Supabase in these traces) |

## Kept

| Change | Endpoint | Predicted | Measured (clean rounds, A then B) | Contract |
|---|---|---|---|---|
| `fetchIssueReceivables`: six batches in flight instead of one after another (`src/lib/bookkeeping/ledger-carried-sek.ts`) | `v1.reconciliation_accounts` | p99 minus 100 to 250 ms (11 waves fewer; the vacation chain beside it then sets the critical path) | p99 674 to 603 ms (-10.5 %), p50 570 to 537 ms | holds, also under load |
| | `mcp.get_agent_briefing` | p99 minus 250 ms | p99 1 805 to 1 145 ms, p50 869 to 849 ms: the p50 barely moved, because the request is CPU-bound once the reads are done (traced) | holds |

Locally the A/B ran four interleaved rounds (A, B, A, B) at 4 requests a second (2 for the reconciliation overview, 1 for the briefing); two of the four rounds ran while other work on the machine held the load average at 17 to 24, and there both sides saturated (p99 3 to 10 s), so only the two clean rounds are compared, and the control endpoint (`v1.customer`) moved 7 % between them. The local mixed check collapsed on both sides for the same reason.

The CI job's first run (this branch against `main`, mixed phase, 30 requests a second for 240 s, about 120 samples for most endpoints, 7 460 in all) is the cleaner measurement:

| Endpoint | Base run A p50 / p95 / p99 | This branch p50 / p95 / p99 | Base run C p50 / p95 / p99 |
|---|---|---|---|
| `mcp.get_agent_briefing` | 1 468 / 1 856 / 3 008 | 1 438 / 1 812 / 1 968 | 1 426 / 1 774 / 4 365 |
| `v1.reconciliation_accounts` | 817 / 1 360 / 2 005 | 803 / 1 364 / 1 867 | 835 / 1 211 / 3 911 |
| `v1.customer` (control) | 266 / 414 / 543 | 265 / 413 / 526 | 295 / 450 / 2 205 |
| all together | 199 / 931 / 1 608 | 184 / 895 / 1 565 | 202 / 1 011 / 2 391 |

The branch is a few percent faster on most endpoints, also on those the change cannot reach: run order, not the change. The briefing's p99 gain is the one that repeats across machines; its p50 does not move, because once its reads are done it is CPU-bound.

### Five reads side by side (measured together)

Each reads exactly what it read before, side by side instead of one after another: the invoice read fields (amount to pay, payment reference, reminders) for the v1 invoice list and detail and the MCP invoice tools; the supplier invoice follow-up reads; the v1 verifikat's receipts and links; line chunks ten in flight, a new one as each finishes; and 2920 and 2940 in the reconciliation overview reading the booked specification alone. Measured together by the CI job (base run A, this change, base run C; mixed phase, about 120 samples per endpoint, 7 460 in all); p50 / p95 / p99 in ms:

| Endpoint | Base run A | With the change | Base run C |
|---|---|---|---|
| `v1.invoices` | 452 / 1 027 / 1 237 | 327 / 551 / 667 | 515 / 818 / 2 097 |
| `mcp.list_invoices` | 507 / 1 122 / 1 323 | 364 / 581 / 700 | 494 / 810 / 1 644 |
| `v1.supplier_invoices` | 150 / 496 / 916 | 108 / 387 / 556 | 150 / 471 / 1 089 |
| `mcp.list_supplier_invoices` | 383 / 870 / 1 154 | 358 / 573 / 676 | 415 / 709 / 1 741 |
| `v1.journal_entry` | 167 / 573 / 907 | 145 / 450 / 577 | 169 / 606 / 1 337 |
| `mcp.query_journal` | 741 / 1 951 / 3 237 | 627 / 1 259 / 2 153 | 666 / 1 551 / 2 862 |
| `v1.reconciliation_accounts` | 651 / 1 239 / 1 655 | 415 / 952 / 1 202 | 671 / 1 103 / 2 402 |
| `v1.customer` (control) | 187 / 484 / 809 | 245 / 362 / 465 | 251 / 509 / 1 363 |
| `session.heartbeat` (control) | 10 / 94 / 197 | 10 / 89 / 185 | 8 / 111 / 364 |
| all together | 156 / 867 / 1 349 | 143 / 682 / 1 156 | 156 / 828 / 1 587 |

The 24 endpoints the change cannot reach moved by a median 2 % in p50, 21 % in p95 and 50 % in p99 against the mean of the two base runs: the run with the change had a quieter tail, so p99 here is the runner, not the change. Against that, the targeted endpoints' p50 fell 11 to 37 % and their p95 19 to 40 %, which is the change. The contract held (4 945 probes), and no endpoint got worse than both base runs.

## Written and left out

The original candidates, and what became of them:

| Change | Endpoints | Predicted p99 |
|---|---|---|
| (kept, above) The three invoice read fields side by side (`withInvoiceReadFields`), the payment reference's two reads side by side, the register coverage read beside the list | `v1.invoices`, v1 invoice detail, `mcp.list_invoices`, `mcp.get_invoice` | minus 75 to 100 ms (3 to 4 waves) |
| (kept) The supplier invoice follow-up reads side by side | `v1.supplier_invoices`, `mcp.list_supplier_invoices` | minus 50 ms (2 waves) |
| (kept) The v1 verifikat's receipts and links side by side | `v1.journal_entry` | minus 25 ms (1 wave) |
| (left out) `get_record` of a verifikat: receipts, links and the rättelse log beside the documents, the documents four at a time | `mcp.get_record` | minus 50 to 75 ms, more with several documents |
| (kept) Line chunks: ten in flight, a new one as each finishes (`fetchLinesByEntryIds`) | `mcp.query_journal` and every report that reads lines | p99 minus 40 to 50 % for long ranges; more database concurrency |
| (kept) 2920 and 2940 in the reconciliation overview read only the booked specification (the computed valuation was read and never used there) | `v1.reconciliation_accounts` | minus 150 to 200 ms (about 8 waves of reads that are not used) |
| (left out) The vacation liability report reads its two halves side by side | the vacation liability report, the accrual detector | minus 150 ms |

The two left out reorder reads that their existing tests feed from a queue in a fixed order (4 and 15 tests); they need those tests rewritten to answer by request rather than by position before they can be measured.

## What failed

- **Fixed rates that saturate.** 8 requests a second is fine for most endpoints and saturates the stack for the heavy ones: the briefing (about 80 calls and 270 ms of CPU each) and the general ledger (dozens of account pages) queued into 30 s timeouts, and their backlog spilled into the next scenario. Heavy endpoints now have their own solo rate and the scenarios a gap to drain.
- **A noise floor from back-to-back runs on a shared machine.** Two full runs of the same code differed by 100 to 600 % in the mixed phase because other work took the CPU partway through. Interleaved A/B rounds (`ab.sh`) helped for the light endpoints; for the heavy ones and the mixed phase the machine stayed the dominant variable, and its memory ran out (swap 18 of 19 GB), so the loop stopped there rather than build and measure further on it.
- **A cookie the load test did not keep.** The first request after a login mints the session-timeout cookie; with a fixed cookie header every session request minted it again (an extra read and a Set-Cookie). The load test now makes that first request in its setup, as a browser does.

## Structural changes waiting for a decision

None was pre-approved, so none was made. Ranked by expected p99 gain on the hot endpoints; each estimate comes from the traces (round trips waited on in sequence, at about 25 ms each in production) and is a prediction, not a measurement.

| # | Change | What it removes | Expected p99 | Cost and risk |
|---|---|---|---|---|
| S1 | Hot reads over a pooled Postgres connection (Supavisor, transaction mode, same region) instead of PostgREST over HTTPS | About 20 of the 25 ms of every sequential call | Every hot endpoint down about half: the 3 fixed waves of an MCP tool call from about 75 to 15 ms; v1 reconciliation accounts about 630 to 300 ms | Large: a second data path, RLS through `request.jwt.claims` per transaction, connection limits on Fluid compute. A design document first. |
| S2 | One RPC that validates the API key, counts the call, reads the connection limits and the caller's membership of the company asked for (migration) | One sequential call on every MCP tool call and v1 request | About 25 ms off p50 and p99 of every MCP and v1 endpoint | Small migration in the door every key goes through; a pg test for every refusal path. |
| S3 | Trigram indexes on `journal_entries.description` and `journal_entry_lines.line_description` (migration, built concurrently) | The scan behind free-text search | `session.journal_entries` p99 about 1.1 s to 0.3 s; `query_journal` with `text` likewise | Write cost on the two hottest write tables. |
| S4 | One SQL function for `query_journal` (the filtered lines and their totals in one statement) | Up to a few hundred sequential reads for a year of a large company | `mcp.query_journal` p99 about 4.6 s to under 0.5 s | A new RPC with the tool's filters; checked against the contract. |
| S5 | Precomputed receivable öre facts and bank reconciliation facts, kept by triggers | 200 to 470 ms of database time per call | `get_reconciliation_status` p99 about 570 to 200 ms | Triggers on invoices, payments and bank rows; a backfill. |
| S6 | Hedged reads: a second identical read when the first has not answered by its p95 (reads only) | The gateway's tail (origin p99 48 ms against p50 11 ms) | 10 to 20 % off p99 of read-heavy endpoints | A new timeout and retry; up to 5 % more read load. |
| S7 | HTTP/2 from the functions to Supabase | Connection setup and head-of-line waits when a request fans out | Small, unmeasured (the local gateway is HTTP/1.1) | A client setting; a preview first. |
| S8 | Node 26 LTS | | 0 to 5 % | A runtime upgrade. |
| S9 | Spare capacity (warm instances) | Cold starts: 0.28 % of MCP invocations | Below p99 | Cost per instance hour. |

Not worth it for these endpoints: edge or CDN caching (every answer is per user and per company), read replicas (the same round trip; they add capacity, not speed), multi-region (functions and database are both in Stockholm, `arn1` and `eu-north-1`).

## API design changes recommended, not made (they change responses)

1. **MCP: fewer handshakes and a smaller catalog.** Most of the MCP endpoint's calls are protocol calls (`initialize`, `tools/list`), not tool calls: clients handshake per conversation and read a catalog of 150+ tools. Advertise `tools.listChanged` with a catalog version so clients keep the list, and default to a short core list with `gnubok_search_tools` for the rest.
2. **`gnubok_get_agent_briefing`: sections on request.** One briefing makes about 80 calls and 270 ms of CPU; a `sections` argument (default: the few an agent reads first) would cut it to a handful of reads.
3. **`gnubok_query_journal`: totals on request, or a cursor.** It reads the full match set for its totals even with `limit: 50`; a year of a large company is about 500 line reads. Totals off by default, or a `next_cursor`, keeps the common call to one page.
4. **`gnubok_get_general_ledger`: page by account.** `limit` cuts the answer, not the read; a per-account cursor would read only what is returned.
5. **v1 `GET /journal-entries/{id}`: `expand=decision_receipts,links`**, so a sync that needs neither skips both side reads; and a batch read (`GET /journal-entries?ids=...`) for integrations that fetch verifikat one by one.
6. **v1 invoice lists: field selection** (`fields=` or `expand=payment_reference,reminders`), so a sync can skip the computed fields.
7. **`/api/worklist/badges` and `/api/auth/heartbeat`: one poll with an ETag (304 when unchanged), or a server-sent stream**, instead of two polls of a mostly unchanged answer.

## The load test in CI

`.github/workflows/perf-load.yml` runs [`scripts/perf/load/ci.sh`](scripts/perf/load/ci.sh) on pull requests labelled `perf:load-test` that change server code, and by hand (`gh workflow run perf-load.yml`): a local stack, the base commit's build and the pull request's, load run A on the base, B on the pull request, C on the base again; it fails when the contract does not hold, or when an endpoint's p99 or p95 is worse than both base runs by more than their gap and by more than 25 %. It reads no secret and reaches nothing outside the runner. It is opt-in because it takes about 45 runner minutes: put the label on a pull request made for speed, or one that changes a hot path.

Its first run (this pull request) passed in 41 minutes: the stack and seed, both builds, the contract recorded on the base and holding on the pull request (4 945 probes), three load runs, the comparison. What it can and cannot catch: the two base runs differed by 1 to 25 % in p95 (median about 9 %) and by 100 to 300 % in p99 for most endpoints, because about 120 samples make a p99 out of the second-worst request and run C had a slow stretch. Its second run, on the same code (only this file changed), failed the first version of the gate: two endpoints' p95 rose 5 and 15 % against a floor that two runs had put at 2 and 11 %. The gate now also requires more than 25 %, which both runs pass and a 60 % slowdown of one endpoint still fails. So the gate catches a change of a quarter or more in p95 and a contract break; a p99 regression needs more samples per endpoint than the job's time allows. On the 4-vCPU runner one `next start` process is near saturation at 30 requests a second (p50 two to three times the local solo numbers): a lower rate for longer, or a nightly run with the solo phase, would give a tighter p99.
