export default {
  rule: 'share-event-day',
  says: 'The day an aktiebok entry\'s event happened is its occurred_on when that is earlier than the day the entry carries, else the entry\'s own day; who owned a share on a day is read with the entries dated so, never moved before an entry they build on.',
  home: 'src/lib/bolaget/register-state.ts: eventDay, datedByEventDay',
  why: 'The K10 read who held the shares at the start of the year by the day each entry was made, so a formation or a sale entered after the register was taken into use counted from the wrong day; a copy that reorders the entries without the guard can also replay a sale before the seller had the shares.',
  match: [
    /\boccurred_on\s*<\s*[\w.]*\bevent_date\s*\?/,
  ],
  sanctioned: ['lib/bolaget/register-state.ts'],
}
