export default {
  rule: 'agm-decision-booked',
  says: "The årsstämma's decision on the year's result is booked once nothing of the result is left on årets resultat or the prior result carry in the year after, and a decided dividend has gone from fritt eget kapital to a debt to the owners or out of an asset since the stämma.",
  home: 'src/lib/bokslut/arsredovisning/agm-decision-booking.ts: agmDecisionBookingStatus',
  why: 'Step 9 of the årsredovisning drew "Bokför stämmans beslut" as not begun whatever the books said, because nothing could tell whether the decision was booked.',
  match: [/\b(?:agm|stamma|meeting)_?decision_?(?:is_?)?booked\s*[:=](?!=)/i],
  sanctioned: ['lib/bokslut/arsredovisning/agm-decision-booking.ts'],
}
