/**
 * Limits of what a person gives the spend routes, without dependencies so
 * the dashboard's dialog checks the same number the server does.
 */

/** The most participants one representation booking takes. */
export const SPEND_REPRESENTATION_PARTICIPANTS_MAX = 1000

/** The most names a person adds to one representation booking; a larger party is booked by hand. */
export const SPEND_REPRESENTATION_NAMES_MAX = 50

/** The longest name a person adds. */
export const SPEND_REPRESENTATION_NAME_LENGTH_MAX = 120
