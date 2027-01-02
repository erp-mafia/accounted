/**
 * Where a person approves or rejects agent proposals, as every text that
 * sends them there names it. A company with the decision inbox
 * (lib/env/att-gora-list-switch.ts) has them in the Inkorg's Att godkänna group
 * and no row of that name; any other company has the row and no Inkorg. The texts
 * name both: most of them are written once for every company (an error's
 * remediation, a tool's schema, a guide), and one connection can reach
 * companies with either menu. /pending opens the proposals in both.
 *
 * lib/errors/structured-errors.ts cannot import this (its browser copy is
 * evaluated on its own), so its texts say "under Att göra (/pending)", which
 * holds in either menu.
 *
 * __tests__/proposals-place.test.ts reads the menu and its labels, so a row
 * that is renamed or moved fails there instead of leaving a text behind.
 *
 * Pure: strings only, importable from anywhere.
 */

/** For the texts agents read: English, with the menu's Swedish names. */
export const PROPOSALS_PLACE = 'Att göra › Inkorg › Att godkänna (Att göra › Att godkänna in a menu without Inkorg)'

/** In Swedish. */
export const PROPOSALS_PLACE_SV = 'Att göra › Inkorg › Att godkänna (Att göra › Att godkänna i en meny utan Inkorg)'

/** In English, with the English menu's names. */
export const PROPOSALS_PLACE_EN = 'To do › Inbox › To approve (To do › To approve in a menu without Inbox)'
