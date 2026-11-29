-- READ ONLY. The dry run of /api/reconciliation/bank-row-repair/cron
-- (lib/reconciliation/bank-row-link-repair.ts): the open bank rows it links on
-- the same day, per kind, worked out without the app. It assumes the
-- matcher's per-account candidate read (20261129103517) is live; before it,
-- the job links no second leg, and only one leg of a transfer typed by hand.
--
-- A candidate is a posted verifikat (not the IB, not a storno, not a
-- rättelse whose original still stands, not settled against another
-- verifikat on the account) with a line on an enabled SEK cash account that
-- no bank row of that account holds. A row holds a verifikat by its pointer
-- or by a voucher link. A row with no cash account holds it on the account
-- too, unless (20260828220000) the company's primary account is another one,
-- the verifikat has lines on two cash accounts or more, and the row moves
-- money the other way than the verifikat's line on the account. A verifikat
-- that a row of an account it has no line on holds is no candidate.
-- The job repairs two kinds of them:
--   typed       a source type a person or an agent types the lines of
--               (manual, vat_settlement, inbox_item, correction: the job's
--               TYPED_VOUCHER_SOURCE_TYPES), no row holding it anywhere;
--   second leg  any source type, held by rows of its other bank accounts and
--               none of this one (a transfer between own accounts, a card or
--               a payout account).
-- A pair is an open SEK row on the account and a candidate's line on the same
-- date for the same amount that nothing rivals: no other open row of the
-- account for the line, no other candidate line (any kind) for the row. A
-- verifikat once unlinked from a bank row (koppla bort) is left out, as the
-- job leaves it.
--
-- Where it may differ from the job, all small: it does not count a pair one
-- to three days apart whose bank reference the verifikat names (the
-- matcher's auto_reference, which links at the unattended floor); it leaves
-- out every live settlement on the account and every rättelse whose original
-- stands, where the matcher leaves out only those that still settle or that a
-- same-day storno cancels. A currency account's lines never score in the
-- matcher's read (it carries no amount in the currency), so only SEK accounts
-- are counted.
--
-- Run before the job (what it should link) and after (what is left: pairs a
-- rival keeps for a person, and rows that arrived since).
with ca as materialized (
  select id, company_id, ledger_account, is_primary
  from public.cash_accounts
  where enabled and coalesce(currency, 'SEK') = 'SEK'
),
keys as materialized (
  select distinct o.company_id, o.date, ca.id as cash_id, ca.ledger_account, ca.is_primary
  from public.open_bank_rows o
  join ca on ca.company_id = o.company_id
   and o.currency = 'SEK'
   and (o.cash_account_id = ca.id or (o.cash_account_id is null and ca.is_primary))
  where o.journal_entry_id is null
),
lines as materialized (
  -- Each probe is an index read: a verifikat's holders by pointer and by voucher link.
  select k.company_id, k.cash_id, k.is_primary, k.ledger_account, e.entry_date, e.id as entry_id,
         e.source_type, l.id as line_id, round(l.debit_amount - l.credit_amount, 2) as amount,
         (exists (select 1 from public.transactions t where t.company_id = e.company_id and t.journal_entry_id = e.id)
          or exists (select 1 from public.transaction_voucher_links v where v.company_id = e.company_id and v.journal_entry_id = e.id)) as held
  from keys k
  join public.journal_entries e on e.company_id = k.company_id and e.entry_date = k.date and e.status = 'posted'
   and e.source_type is distinct from 'opening_balance' and e.source_type is distinct from 'storno'
  join public.journal_entry_lines l on l.journal_entry_id = e.id and l.account_number = k.ledger_account
  where not exists (select 1 from public.account_reconciliation_settlements s
                    where s.company_id = e.company_id and s.journal_entry_id = e.id
                      and s.account_number = k.ledger_account and s.undone_at is null)
    -- A rättelse moved to a later open year while its original stands (20261124150000).
    and not (e.source_type = 'correction' and exists (
      select 1 from public.journal_entries o where o.id = e.correction_of_id and o.status = 'posted'))
    -- Held by a row of this account: no candidate here.
    and not exists (
      select 1
      from (select t.cash_account_id, t.amount from public.transactions t
            where t.company_id = e.company_id and t.journal_entry_id = e.id
            union all
            select t.cash_account_id, t.amount from public.transaction_voucher_links v
            join public.transactions t on t.id = v.transaction_id
            where v.company_id = e.company_id and v.journal_entry_id = e.id) h
      where h.cash_account_id = k.cash_id
         or (h.cash_account_id is null and not (
               exists (select 1 from public.cash_accounts p
                       where p.company_id = e.company_id and p.is_primary and p.ledger_account <> k.ledger_account)
               and (select count(distinct x.account_number) from public.journal_entry_lines x
                    join public.cash_accounts c2 on c2.company_id = e.company_id and c2.ledger_account = x.account_number
                    where x.journal_entry_id = e.id) >= 2
               and sign(h.amount) <> 0
               and sign(h.amount) <> sign((select sum(x.debit_amount - x.credit_amount) from public.journal_entry_lines x
                                           where x.journal_entry_id = e.id and x.account_number = k.ledger_account))
               and sign((select sum(x.debit_amount - x.credit_amount) from public.journal_entry_lines x
                         where x.journal_entry_id = e.id and x.account_number = k.ledger_account)) <> 0)))
    -- Held by a row of an account the verifikat has no line on: no candidate.
    and not exists (
      select 1
      from (select t.cash_account_id from public.transactions t
            where t.company_id = e.company_id and t.journal_entry_id = e.id
            union all
            select t.cash_account_id from public.transaction_voucher_links v
            join public.transactions t on t.id = v.transaction_id
            where v.company_id = e.company_id and v.journal_entry_id = e.id) h
      join public.cash_accounts hca on hca.id = h.cash_account_id
      where not exists (select 1 from public.journal_entry_lines jl
                        where jl.journal_entry_id = e.id and jl.account_number = hca.ledger_account))
),
cand as materialized (
  -- Driven from the candidate lines, each probing the open rows of its day by index.
  select o.id as row_id, ln.company_id, ln.entry_id, ln.source_type, ln.line_id, ln.held
  from lines ln
  join ca on ca.id = ln.cash_id
  join public.open_bank_rows o on o.company_id = ln.company_id and o.date = ln.entry_date
   and round(o.amount, 2) = ln.amount and o.currency = 'SEK'
   and (o.cash_account_id = ca.id or (o.cash_account_id is null and ca.is_primary))
  where o.journal_entry_id is null
),
per_row as (select row_id, count(distinct line_id) as n from cand group by row_id),
per_line as (select line_id, count(distinct row_id) as n from cand group by line_id),
pairs as (
  select c.*,
         case when c.held then 'second leg' else 'typed' end as kind
  from cand c
  join per_row pr on pr.row_id = c.row_id and pr.n = 1
  join per_line pl on pl.line_id = c.line_id and pl.n = 1
  where (c.held or c.source_type in ('manual', 'vat_settlement', 'inbox_item', 'correction'))
    -- Most log rows carry no company_id: found by the verifikat's id, as the
    -- pointer or among a split row's verifikat. A row a person ignored
    -- (previous_state.reason) is no koppla bort.
    and not exists (select 1 from public.payment_match_log p
                    where p.action = 'unmatched' and p.previous_state->>'reason' is null
                      and (p.previous_state->>'journal_entry_id' = c.entry_id::text
                           or p.previous_state->'journal_entry_ids' ? c.entry_id::text))
)
select coalesce(kind, 'all') as kind, coalesce(source_type, 'all') as source_type,
       count(*) as pairs, count(distinct company_id) as companies
from pairs
group by rollup(kind, source_type)
order by kind nulls first, pairs desc;
