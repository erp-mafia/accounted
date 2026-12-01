-- bank_configuration_token: the posted 19xx ledger set reads the ledger
-- summaries.
--
-- What happened. The token (20261028121000) fingerprints a company's bank
-- configuration: its bank connections, its cash accounts, and the 19xx
-- ledger accounts that hold a posted or reversed line. The bank callback,
-- the account selection, the disconnect and the bank feed compute it on
-- every call. Its ledger part read every journal line of every posted and
-- reversed verifikat of the company to find the 19xx ones: one probe per
-- verifikat, so the cost grew with the whole history. For a large ledger it
-- ran past the 8 s statement timeout of the authenticated role, and the bank
-- reconnect failed until a retry found the pages cached.
--
-- What changes. A company whose ledger summaries are built
-- (ledger_account_days_ready, 20261023093900) reads ledger_account_days
-- instead: the same posted and reversed lines per account and day, kept in
-- step with the journal by triggers. An account is in the set when its rows
-- count at least one line (the slots of a key sum to the key's line count,
-- so a key whose lines all left sums to zero until compaction removes it).
-- The read is one range of the primary key (company_id, fiscal_period_id,
-- account_number, ...): the company's summary index entries, checked against
-- the 19xx range inside the index (account_number follows fiscal_period_id,
-- so the range is not a prefix), and only the 19xx rows fetched from the
-- table. One summary row per account and day is far fewer than one probe
-- per verifikat. A company without summaries keeps
-- the line read unchanged, as in cash_account_ledger_evidence
-- (20261031110900).
--
-- Same token out: tests/pg/bank-configuration-token-ledgers.pg.test.ts
-- compares it with the previous body through posting, storno, inline
-- rättelse, a deleted verifikat, uncompacted slots and both paths.
--
-- Everything else is copied from 20261028121000, the latest migration that
-- defines the function. SECURITY INVOKER, STABLE, the SET clauses, the owner
-- and the grants stay as they are (CREATE OR REPLACE keeps owner and grants).

CREATE OR REPLACE FUNCTION public.bank_configuration_token(p_company_id uuid)
 RETURNS text
 LANGUAGE sql
 STABLE
 SET search_path TO ''
 SET "TimeZone" TO 'UTC'
AS $function$
  SELECT encode(extensions.digest(jsonb_build_object('version', 1, 'company', p_company_id,
    'connections', (SELECT coalesce(jsonb_agg(public.bank_connection_configuration_state(to_jsonb(b)) ORDER BY b.id), '[]')
      FROM public.bank_connections b WHERE b.company_id = p_company_id),
    'cash', (SELECT coalesce(jsonb_agg(to_jsonb(c) - public.cash_account_observation_keys() ORDER BY c.id), '[]')
      FROM public.cash_accounts c WHERE c.company_id = p_company_id),
    'posted_ledgers', (SELECT coalesce(jsonb_agg(account_number ORDER BY account_number), '[]') FROM (
      SELECT d.account_number FROM public.ledger_account_days d
      WHERE public.ledger_account_days_ready(p_company_id)
        AND d.company_id = p_company_id
        AND d.account_number >= '1900' AND d.account_number < '2000'
        AND d.account_number ~ '^19[0-9]{2}$'
      GROUP BY d.account_number
      HAVING sum(d.line_count) > 0
      UNION ALL
      SELECT DISTINCT l.account_number FROM public.journal_entry_lines l JOIN public.journal_entries j ON j.id = l.journal_entry_id
      WHERE NOT public.ledger_account_days_ready(p_company_id)
        AND j.company_id = p_company_id AND j.status IN ('posted','reversed') AND l.account_number ~ '^19[0-9]{2}$'
    ) ledgers)
  )::text, 'sha256'), 'hex');
$function$;
