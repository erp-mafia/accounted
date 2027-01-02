-- Loaded before the SQL of a bug (replay.mjs). A bug in a database function
-- comes back as a change to the function as it stands today, so what main has
-- changed elsewhere in it stays:
--
--   SELECT pg_temp.put_back('public.f(uuid)', '<lines today>', '<lines with the bug>', ...);
--
-- Lines that are not there exactly once stop it: the undo is out of date.
CREATE FUNCTION pg_temp.put_back(target regprocedure, VARIADIC pairs text[]) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  definition text := pg_get_functiondef(target);
BEGIN
  FOR i IN 1 .. array_length(pairs, 1) BY 2 LOOP
    IF array_length(string_to_array(definition, pairs[i]), 1) IS DISTINCT FROM 2 THEN
      RAISE EXCEPTION '% no longer has the lines "%"', target, left(btrim(pairs[i]), 80);
    END IF;
    definition := replace(definition, pairs[i], pairs[i + 1]);
  END LOOP;
  EXECUTE definition;
END;
$$;
