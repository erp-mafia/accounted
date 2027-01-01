/** Northmill takes letters, digits and spaces in the payer's own note; its own form drops everything else as it is typed. */
export const OWN_NOTE_MAX = 120
export const cleanOwnNote = (value: string) => value.replace(/[^a-zA-Z0-9 åäöÅÄÖ]/g, '').slice(0, OWN_NOTE_MAX)
