# Received self-billing invoice number preflight

Before applying migration 20261201000002, a database maintainer with read
access across companies runs this query in a private session. Each result is
one key the index would reject, with the invoice IDs needed for investigation.
Keep the results with the maintainer handling that database.

```sql
SELECT company_id, customer_id, btrim(external_invoice_number) AS customer_number,
       array_agg(id ORDER BY id) AS invoice_ids
FROM public.invoices
WHERE is_self_billed
  AND company_id IS NOT NULL AND customer_id IS NOT NULL
  AND external_invoice_number IS NOT NULL
GROUP BY company_id, customer_id, btrim(external_invoice_number)
HAVING count(*) > 1;
```

If any rows appear, pause the rollout. Compare the original customer documents
and linked vouchers for every invoice in each group. The responsible maintainer
and accounting owner must approve any evidence-backed correction through the
supported accounting workflow and retain the originals, links and audit trail.
If both references are genuinely identical or a correction would change a posted
record without an approved correction path, keep the migration pending and
escalate the numbering rule. Do not renumber, delete, or post entries to make
the query pass. Hosted reconciliation belongs to the platform maintainers.

With zero groups, apply the pending migrations through the usual Supabase
migration runner. The migration repeats the collision check before starting
the index and reports this runbook if it finds duplicates. Writes can race
that check. The concurrent unique build
checks the live rows and fails on a collision.

## Interrupted or failed build

Stop concurrent migration runners. Inspect migration history and the catalog:

```sql
SELECT i.indrelid::regclass AS indexed_table, i.indisvalid, i.indisunique,
       pg_get_indexdef(i.indexrelid) AS definition
FROM pg_index i
WHERE i.indexrelid = to_regclass('public.idx_invoices_self_billed_number');
```

If the migration is pending and the index is absent, repeat the preflight and
retry. If this exact build left an invalid index, confirm no build is active
in pg_stat_progress_create_index and check the table and definition against
the migration. Only then, under maintainer control, run the following command
on its own outside a transaction, repeat the preflight and retry.

```sql
DROP INDEX CONCURRENTLY public.idx_invoices_self_billed_number;
```

Preserve a valid index. If history and catalog disagree, or the definition
differs, stop for maintainer review. After success verify that the migration
is recorded and the catalog shows the expected unique, valid partial index.
