/**
 * Where an owner who set up the wrong company undoes it.
 *
 * A company's org number is its legal identity and stays locked once saved,
 * so a wrong company is never corrected in place: the owner deletes it, with
 * the company name typed as confirmation, and adds the right one. That dialog
 * lives in Settings, Företag, and its "wrong company" door goes on to "Lägg
 * till företag" after the delete (components/settings/company-deletion.ts).
 *
 * Three places have to agree on the address, so it is written once here: the
 * done screen of the onboarding journey, the first place a wrong company is
 * seen; the settings page, which opens the dialog for the hash; and the
 * first-session books gate, which has to let this page through or the link
 * leads straight back to the books act.
 */

/** The settings page that holds the delete-company dialog. */
export const WRONG_COMPANY_PATH = '/settings/company'

/** Hash that makes the page open the dialog through its wrong-company door. */
export const WRONG_COMPANY_HASH = 'wrong-company'

/** Deep link to the delete-company dialog's wrong-company door. */
export const WRONG_COMPANY_HREF = `${WRONG_COMPANY_PATH}#${WRONG_COMPANY_HASH}`
