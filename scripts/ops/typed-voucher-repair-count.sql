-- READ ONLY. The dry run of /api/reconciliation/typed-voucher-repair/cron
-- (lib/reconciliation/typed-voucher-link-repair.ts): the open bank rows it
-- links, per source type, worked out without the app.
--
-- A pair is an open bank row and a line on its enabled cash account, on the
-- same date and for the same amount in the account's currency, of a posted
-- verifikat whose lines a person or an agent typed (manual, vat_settlement,
-- inbox_item, correction) that no bank row holds. A row with no cash account
-- belongs to the company's primary account in the row's currency. A pair is
-- linked only when nothing rivals it: no other such row for the line and no
-- other line of any unlinked verifikat (every source type but the IB and the
-- storno) for the row. A verifikat settled against another one, or once
-- unlinked from a bank row (koppla bort), is left out, as the job leaves it.
--
-- What the job does beyond this count: a verifikat dated one to three days
-- from a row becomes a suggestion on the row, not a link. Before the per-
-- account candidate read is live, a verifikat that a row on another bank
-- account holds is no candidate here or in the job.
--
-- Run before the job (the number it should link) and after (what is left:
-- pairs it found rivalled, and rows that arrived since).
with ca as materialized (
  select id, company_id, ledger_account, is_primary, coalesce(currency, 'SEK') as currency
  from public.cash_accounts
  where enabled
),
r as materialized (
  select t.id, t.company_id, t.date, round(t.amount, 2) as amount, ca.ledger_account, ca.currency
  from public.open_bank_rows t
  join ca on ca.company_id = t.company_id
   and coalesce(t.currency, 'SEK') = ca.currency
   and (t.cash_account_id = ca.id or (t.cash_account_id is null and ca.is_primary))
  where t.journal_entry_id is null
),
keys as materialized (select distinct company_id, date, ledger_account, currency from r),
lines as materialized (
  select k.company_id, e.entry_date, k.ledger_account, k.currency, e.id as entry_id, e.source_type, l.id as line_id,
         case
           when k.currency = 'SEK' then round(l.debit_amount - l.credit_amount, 2)
           when l.currency = k.currency and l.amount_in_currency is not null
             then case when l.debit_amount > 0 then abs(l.amount_in_currency) when l.credit_amount > 0 then -abs(l.amount_in_currency) end
         end as amount
  from keys k
  join public.journal_entries e on e.company_id = k.company_id and e.entry_date = k.date and e.status = 'posted'
   and e.source_type is distinct from 'opening_balance' and e.source_type is distinct from 'storno'
  join public.journal_entry_lines l on l.journal_entry_id = e.id and l.account_number = k.ledger_account
  where not exists (select 1 from public.transactions t where t.company_id = e.company_id and t.journal_entry_id = e.id)
    and not exists (select 1 from public.transaction_voucher_links v where v.company_id = e.company_id and v.journal_entry_id = e.id)
    and not exists (select 1 from public.account_reconciliation_settlements s
                    where s.company_id = e.company_id and s.journal_entry_id = e.id and s.undone_at is null)
),
cand as materialized (
  -- Driven from the candidate lines, each probing the open rows of its day by index.
  select o.id as row_id, ln.company_id, ln.entry_id, ln.source_type, ln.line_id
  from lines ln
  join ca on ca.company_id = ln.company_id and ca.ledger_account = ln.ledger_account
  join public.open_bank_rows o on o.company_id = ln.company_id and o.date = ln.entry_date
   and round(o.amount, 2) = ln.amount and coalesce(o.currency, 'SEK') = ca.currency
   and (o.cash_account_id = ca.id or (o.cash_account_id is null and ca.is_primary))
  where o.journal_entry_id is null
),
per_row as (select row_id, count(distinct line_id) as n from cand group by row_id),
per_line as (select line_id, count(distinct row_id) as n from cand group by line_id),
pairs as (
  select c.* from cand c
  join per_row pr on pr.row_id = c.row_id and pr.n = 1
  join per_line pl on pl.line_id = c.line_id and pl.n = 1
  where c.source_type in ('manual', 'vat_settlement', 'inbox_item', 'correction')
    -- Most log rows carry no company_id: found by the verifikat's id, as the
    -- pointer or among a split row's verifikat.
    and not exists (select 1 from public.payment_match_log p
                    where p.action = 'unmatched'
                      and (p.previous_state->>'journal_entry_id' = c.entry_id::text
                           or p.previous_state->'journal_entry_ids' ? c.entry_id::text))
)
select coalesce(source_type, 'all typed') as source_type, count(*) as pairs, count(distinct company_id) as companies
from pairs
group by rollup(source_type)
order by pairs desc;
