-- event_log: one person's events of one type, newest first, with the company
-- each belongs to.
--
-- Two reads ask the log for a person's mcp.tool_called rows:
--   gnubok_list_companies orders the companies by when the person's agent
--   last worked in each (extensions/general/mcp-server/server.ts): the newest
--   300 rows of that type for the user, in the companies the key reaches,
--   by created_at descending;
--   Hem asks whether the person's agent has done any work yet before it
--   offers a first task (hasAgentWorked, lib/onboarding/ai-clients.server.ts):
--   one row of that type for the user that an API key made and that
--   succeeded.
-- The log has (user_id, sequence), (event_type, created_at) and
-- (company_id, event_type, sequence), and none of them answers "this user,
-- this type, newest first". For a person whose agent has made many calls the
-- planner intersects two of them, visits every matching row in the table and
-- sorts them to return 300; the second read does the same to return one. On a
-- log this size that is most of the person's history read from disk per call,
-- and the first read passes the statement timeout.
--
-- This index holds a user's events of one type in created_at order, so the
-- newest 300 are the first 300 entries.
--
-- company_id is a key column on purpose, and last. Without it the planner
-- does not take the ordered path: it assumes the company filter is unrelated
-- to the user, expects to walk most of the user's entries before it has 300
-- matches, and keeps the intersect-and-sort plan with this index as one of
-- its two inputs. As a key column the filter is answered from the index
-- entry, the ordered walk is priced as what it is, and the first read (it
-- selects company_id and created_at only) needs no visit to the table for
-- pages vacuum has marked all-visible.
--
-- Not a partial index on the one event type: PostgREST sends the type as a
-- parameter of a prepared statement, and once that statement runs on a
-- generic plan a predicate on event_type cannot be proven, so the index
-- would be dropped from the plan again after a few executions.
--
-- The code needs no change: before the index exists the same reads run as
-- they do today.
--
-- Built CONCURRENTLY so events keep being written during the build; the CLI
-- that applies migrations runs it outside the migration's transaction, and a
-- half-built index left by a cancelled run is dropped first (on a normal run
-- the drop finds nothing). As in
-- 20261126000200_journal_entries_company_id_id_period_index, the timeout is
-- lifted for the build and restored after, and the drop gives up within
-- seconds instead of holding the table behind a long transaction.
--
-- pg-test: skip an index only; no trigger, RPC, policy or constraint changes.

SET statement_timeout = 0;

SET lock_timeout = '5s';

DROP INDEX IF EXISTS public.idx_event_log_user_type_created_company;

RESET lock_timeout;

CREATE INDEX CONCURRENTLY idx_event_log_user_type_created_company
  ON public.event_log (user_id, event_type, created_at DESC, company_id);

RESET statement_timeout;
