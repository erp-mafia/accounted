/**
 * Which begäran om utbetalning a file is, by the day it is made.
 *
 * From 1 January 2027 a begäran for rot, rut or grön teknik states whether
 * underentreprenörer or bemanningsföretag have or have not been used for the
 * work, and "Uppgifterna ska lämnas på heder och samvete" (lag 2009:194 9 § 6
 * and lag 2020:1066 9 § 7, as worded by SFS 2026:1905 and 2026:1906, in force
 * 2027-01-01). Begaran.xsd V1.1 (effectiveFrom 2027-01-01) carries them as
 * Underentreprenor and Bemanningsforetag, "obligatoriska" in every Arende.
 * Skatteverket's schema pages: "Om förslagen beslutas kan version 1.1 användas
 * från och med den 1 januari 2027. Det går att använda äldre versioner men då
 * behöver de nya uppgifterna fyllas i manuellt i e-tjänsten." So a file made
 * from that day is V1.1 with both answers, and one made before it stays V6
 * (rot, rut) or V1.0 (grön teknik), which cannot carry them.
 */
export const BEGARAN_ANSWERS_FROM = '2027-01-01'

/** Whether a begäran made on `today` (YYYY-MM-DD) is V1.1 and carries the two answers. */
export function begaranRequiresAnswers(today: string): boolean {
  return today >= BEGARAN_ANSWERS_FROM
}
