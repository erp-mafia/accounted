/**
 * What the workflow skills tell an agent about correcting a verifikat whose
 * date is behind a lock. One text, because four skills each said it their own
 * way and all four said the correction is refused until the user unlocks.
 *
 * The behaviour lives in lib/core/bookkeeping/storno-target.ts (where the pair
 * lands) and lib/vat/moved-correction-vat.ts (which declaration its moms
 * belongs to); __tests__/correction-behind-a-lock.test.ts holds the skills and
 * the Claude plugin to it.
 */

/** The booking: which tool, where it lands, and what is still refused. */
export const CORRECTION_BEHIND_A_LOCK =
  '`gnubok_correct_entry` works on a verifikat behind a lock (a locked or closed year, or a date on or before "Bokföring låst t.o.m."): it books the storno and the corrected verifikat in the first open period, both naming the original, and the lock stays (BFL 5 kap 5 §). Nothing has to be unlocked for it. It is refused for an opening balance, a year-end verifikat and a momsredovisning, whose dates are fixed, and when no fiscal year covers the first open day (`NO_OPEN_PERIOD_FOR_DATE`). The year\'s currency revaluation is refused too until the year is closed (`CURRENCY_REVALUATION_CORRECTION_OWN_FLOW`): its date has to be opened by the user, and then it is reversed, not corrected. `gnubok_reverse_journal_entry` does not move by itself: it needs a `reversal_date` that is open and in the original\'s fiscal year.'

/** The moms of that pair: which declaration it belongs to. */
export const VAT_OF_CORRECTION_BEHIND_A_LOCK =
  'When such a correction changes moms, the difference still belongs to the original verifikat\'s VAT period, not to the period it was booked in; `warnings` in the staged preview names the period. If that declaration is filed, the user corrects it at Skatteverket (egen rättelse). If it is not filed, the difference belongs in it: tell the user, who can move the lock date back so that the correction lands in its own period. Either way it must not be declared in the later period, whose rutor in Accounted include the pair: say so before that period is filed. Moms in the wrong period carries skattetillägg (SFL 49 kap 13 §).'
