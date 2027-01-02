-- Ids in the order they are made, for the three tables every verifikat writes.
--
-- A random id lands anywhere in its index. These indexes are far larger than
-- the memory for pages, so nearly every row written waited for a page of the
-- primary key to come from disk, and for one more in each index that starts
-- with the verifikat's id (the lines', the audit log's). After a checkpoint
-- each of those pages also goes whole into the write-ahead log, for one row.
--
-- A version 7 id (RFC 9562) starts with the time it was made. New rows go side
-- by side in every index, on pages already in memory, and what was written
-- together is read together.
--
-- Ids made before this stay as they are. An id is not a secret, before or
-- after: this one says when the row was made, as created_at does, and has 62
-- random bits.

CREATE OR REPLACE FUNCTION public.uuid_generate_v7()
RETURNS uuid
LANGUAGE sql
VOLATILE
PARALLEL SAFE
-- No SET search_path: it would stop the planner from inlining the function,
-- and every name below is qualified.
AS $$
  -- Milliseconds (12 hex digits), the version, the fraction of the millisecond
  -- in 4096 parts (3 digits), then the variant and the random end of a random id.
  SELECT (
    overlay(
      pg_catalog.lpad(pg_catalog.to_hex((pg_catalog.date_part('epoch', pg_catalog.clock_timestamp()) * 4096000)::bigint), 15, '0')
      placing '7' from 13 for 0)
    || pg_catalog.right(pg_catalog.gen_random_uuid()::text, 17)
  )::uuid;
$$;

COMMENT ON FUNCTION public.uuid_generate_v7() IS
  'A time-ordered id (UUID version 7, RFC 9562): the default id of a table that grows large, so that new rows go side by side in its indexes.';

-- A new default is a change to the catalogue alone, but it takes each table for
-- itself, and everyone who comes after waits behind it. So: all three at once
-- or none, a fifth of a second for each, and again until it goes through.
DO $$
BEGIN
  FOR attempt IN 1..60 LOOP
    BEGIN
      PERFORM pg_catalog.set_config('lock_timeout', '200ms', true);
      ALTER TABLE public.journal_entries ALTER COLUMN id SET DEFAULT public.uuid_generate_v7();
      ALTER TABLE public.journal_entry_lines ALTER COLUMN id SET DEFAULT public.uuid_generate_v7();
      ALTER TABLE public.audit_log ALTER COLUMN id SET DEFAULT public.uuid_generate_v7();
      RETURN;
    EXCEPTION WHEN lock_not_available THEN
      PERFORM pg_catalog.pg_sleep(0.5);
    END;
  END LOOP;
  RAISE EXCEPTION 'journal_entries, journal_entry_lines and audit_log were busy for a minute: run the migration again';
END;
$$;
