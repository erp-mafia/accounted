-- A worked day can be several shifts.
--
-- salary_worked_days holds one row per employee and date with one start_time
-- and one end_time. A day with a break, or with two shifts, did not fit: the
-- OB rules then paid the time between the shifts as if it was worked.
--
-- shifts lists them in the order they were worked, when there is more than
-- one. start_time and end_time stay the first start and the last end, so every
-- reader of them reads what it did, and the CHECK holds the three together: a
-- writer that changes the times and forgets the list is refused. What the list
-- looks like is a function, so that another table can hold one the same way.
--
-- Additive: existing rows keep shifts NULL, one shift or no times.

CREATE FUNCTION public.worked_shifts_shape(p_shifts jsonb, p_start_time time, p_end_time time)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = public
AS $$
  SELECT CASE
    WHEN p_shifts IS NULL THEN true
    WHEN jsonb_typeof(p_shifts) <> 'array' THEN false
    ELSE
      jsonb_array_length(p_shifts) BETWEEN 2 AND 24
      -- strict: a list inside the list, or a time that is no text, is no shift.
      -- The default (lax) would unwrap the one and read the other.
      AND jsonb_array_length(p_shifts) = jsonb_array_length(jsonb_path_query_array(
        p_shifts,
        'strict $[*] ? (
          @.start_time like_regex "^(([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]|24:00:00)$"
          && @.end_time like_regex "^(([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]|24:00:00)$"
        )'
      ))
      AND p_start_time IS NOT NULL
      AND p_end_time IS NOT NULL
      AND p_shifts -> 0 ->> 'start_time' = p_start_time::text
      AND p_shifts -> -1 ->> 'end_time' = p_end_time::text
  END;
$$;

COMMENT ON FUNCTION public.worked_shifts_shape(jsonb, time, time) IS
  'Whether a list of shifts is NULL (one shift, or no times) or 2 to 24 {start_time, end_time} as HH:MM:SS, whose first start and last end are the row''s own start_time and end_time.';

-- A CHECK runs as whoever writes the row: a member's session or the server.
REVOKE ALL ON FUNCTION public.worked_shifts_shape(jsonb, time, time) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.worked_shifts_shape(jsonb, time, time) TO authenticated, service_role;

ALTER TABLE public.salary_worked_days
  ADD COLUMN IF NOT EXISTS shifts jsonb;

ALTER TABLE public.salary_worked_days
  ADD CONSTRAINT salary_worked_days_shifts_shape
    CHECK (public.worked_shifts_shape(shifts, start_time, end_time));

COMMENT ON COLUMN public.salary_worked_days.shifts IS
  'The shifts of a day worked in more than one: [{"start_time": "12:00:00", "end_time": "16:00:00"}, ...] in the order worked. NULL for one shift (start_time, end_time) or no times. The time between two shifts is not worked.';

NOTIFY pgrst, 'reload schema';
