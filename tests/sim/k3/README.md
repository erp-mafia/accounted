# The K3 case

A made-up small aktiebolag with three closed years: 2023 under K2, 2024 as its
first year under K3 and 2025 as its second. Its books are kept through the same
MCP tools as the simulated company's, in a throwaway database, and its two K3
årsredovisningar come out as files: the ones Bolagsverket asks for when it
certifies a K3 årsredovisning.

What the books hold, all in `generate.ts`:

- a building, split on its components at the transition to K3 (35.18), written
  down once (2024), with a tax plan that runs faster than the books;
- the uppskjuten skatt that difference gives: the opening one against equity in
  the transition, then one the bokslut books each year;
- the company's own development, capitalised from 2024, with its fond för
  utvecklingsutgifter;
- an instrument bought in 2024 and sold in 2025 with a gain, and shares in
  another company, a third of them sold in 2025;
- the land written up in 2025, with its uppskjuten skatt and uppskrivningsfond:
  the company states the amount in the anläggningsnot;
- the bank loan as an agreement and its fastighetsinteckning as a ställd
  säkerhet, both in the register the note reads;
- a board of two, and a revisor.

## Build it and write the files

```bash
npm run tools:pg:reset          # the database, once (Docker)
npm run sim:build -- --k3       # the company, about two minutes, then its files
npm run sim:build -- --k3 --files   # the files again, from the company already built
```

`TOOL_PG_REST_URL` and `TOOL_PG_DATABASE_URL` point it at another database on
this machine. The files land in `.local/sim-k3/files/`, which is never
committed: the signed årsredovisning of each K3 year as `.xhtml` (iXBRL) and
`.pdf`. K3 is switched on for this company alone, and the register of avtal och
säkerheter for every company, in that process.

Bolagsverket's test bench takes only a company registered in its accept
environment. Give that company here, never in the repository:

```bash
SIM_K3_COMPANY_NAME='...' SIM_K3_ORG_NUMBER='...' SIM_K3_REGISTERED_OFFICE='...' npm run sim:build -- --k3
```

## Judge it

```bash
npm run test:sim:k3                                              # the files against answer-key.ts
npm run validate:ixbrl -- .local/sim-k3/files/arsredovisning-k3-2024.xhtml   # Arelle, about five minutes a file
```

`npm test` runs neither. The nightly run builds the case and judges its files
(`.github/workflows/nightly.yml`, job `sim-company-k3`), and so does a pull
request that changes `tests/sim/` or `scripts/sim/`; the files are kept with
the run. Arelle stays by hand. `answer-key.ts` works the
figures out from the events and the rules, and imports no product code but the
öre rounding (`roundOre`).

## Outside the MCP tools

Four acts have no MCP tool. For each the case calls the function the
dashboard's route calls, with the body parsed by the route's own schema where
the route has one, and writes no SQL:

| Act | Function | Dashboard route |
| --- | --- | --- |
| Register a supplier invoice | `createSupplierInvoice`, body `CreateSupplierInvoiceSchema` | `POST /api/supplier-invoices` |
| Choose K3 for a year | `changeAccountingFramework` | `PATCH /api/company/current` |
| Post the year's uppskjuten skatt | `requireClosingRatesForDeferredTax`, then `postDeferredTax` | `POST /api/bookkeeping/fiscal-periods/:id/bokslutsdispositioner`, item `uppskjuten_skatt_kap29` |
| Record a signature | `recordArsredovisningSignature`, body `SignatureTransitionSchema` | `PATCH /api/bookkeeping/fiscal-periods/:id/arsredovisning/signatures/:signatureId` |

The files come from `getArsredovisningIxbrlFile` and `getArsredovisningPdfFile`,
the functions behind the dashboard's two downloads.

## The lock's day: one write past the product

The case dates each lock on its day in the company's life, so that the board's
signatures, the revisor's påteckning, the årsstämma and the
fastställelseintyg follow one another as they would. No door of the product
can do that:

- the lock (`create_annual_report_version_with_signatures`) stamps
  `finalized_at` with Postgres's `now()` and takes no date;
- the trigger `enforce_annual_report_signature_version_state` refuses a
  signature dated before that day or after Postgres's today;
- the trigger `enforce_annual_report_version_immutability` refuses any change
  to `finalized_at` once it is set;
- no route, tool or setting takes a lock date, and the sim clock
  (`../clock.ts`) moves only the build's own `Date`, never Postgres's.

Locked on the build's own day instead, as the simulated company's are, the
board could sign no earlier than that day and the stämma come no earlier than
the signatures, so the stämma that decided the dividend the 2025 books paid in
June 2025 would be held long after it. So `dateLock` in `annual-report.ts`
moves `finalized_at` back with that one immutability trigger set aside, for
one UPDATE in one transaction, in the case's own throwaway database. Every
other trigger runs, the audit log's included.

No figure in the files depends on it. The lock froze the version's content
(`report_data`, `ixbrl_data`, `content_hash`) before the UPDATE, the UPDATE
writes `finalized_at` alone, and no document reads `finalized_at`: the
documents print the signatures' `signed_at`, the stämma's date and the day
they are made (`version-ixbrl.ts`, `file-service.ts`).
