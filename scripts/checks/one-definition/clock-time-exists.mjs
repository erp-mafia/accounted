export default {
  rule: 'clock-time-exists',
  says: 'A time on the clock that comes from outside is checked with clockTimeSchema or isClockTime: one that exists, 00:00 to 24:00, seconds optional.',
  home: 'src/lib/invariants/clock-time.ts: isClockTime (clockTimeSchema in zod.ts)',
  why: 'The shape alone was checked at two doors to the worked days, so 25:00 and 12:60 passed: a dry run answered that the day would be stored, and the real call failed in Postgres as a server error.',
  match: [
    // /^\d{2}:\d{2}(:\d{2})?$/: two digits, a colon and two digits, whatever they are.
    /\/\^\\d\{2\}:\\d\{2\}\((?:\?:)?:\\d\{2\}\)\?\$\//,
  ],
}
