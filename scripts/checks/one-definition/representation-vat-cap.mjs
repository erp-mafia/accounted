// A head count named as one: participants, attendees.length, guests, people, pax, headcount.
const HEADS = String.raw`[\w.]*(?:participant|attendee|guest|people|person|headcount|pax|diner|deltagar)[\w.]*`
// The rule's amounts per person: the 300 kr base, 18, 36 and 75 kr per rate, the 46 and 33 kr schablons.
const AMOUNT = String.raw`(?:18|33|36|46|75|300)`
// The amounts no other rule here multiplies by a bare n (300 * n and 18 * n are left to ordinary code).
const AMOUNT_BY_N = String.raw`(?:33|36|46|75)`
// A per-person cap or limit by name: LIMIT_PER_PERSON, perPersonCap, baseCapPerPerson.
const CAP_PER_PERSON = String.raw`(?=\w*per_?person)(?=\w*(?:cap|limit|max|base|schablon|vat|moms|represent|avdrag))\w+`
// A per-person amount named for VAT: then any factor is the rule.
const VAT_PER_PERSON = String.raw`(?=\w*per_?person)(?=\w*(?:vat|moms|represent|schablon|avdrag))\w+`

export default {
  rule: 'representation-vat-cap',
  says: 'The VAT on a representation meal is deductible on at most 300 kr excl. moms per person and occasion: nothing without participants, 18, 36 or 75 kr per person at one rate, and with several rates the base shared by proportion or the 46 or 33 kr schablon when it is reached and higher (ML 13 kap 24-25 §§, dnr 8-125142-2026).',
  home: 'src/lib/vat/representation-cap.ts: representationVatDeduction',
  why: 'The sandbox demo voucher computed the cap with its own 300 kr constant, the agent prompt and the comments beside the representation defaults described it in prose, and Kortköp refused representation outright, so each door held its own reading.',
  match: [
    // 46 * participants, 36 * attendees.length, 46 * (headcount), 36 * pax.
    new RegExp(String.raw`\b${AMOUNT}\s*\*\s*\(?\s*${HEADS}`, 'i'),
    // participants * 46, people * 36, attendees.length * 75.
    new RegExp(String.raw`${HEADS}\s*\)?\s*\*\s*${AMOUNT}\b`, 'i'),
    // 36 * n, n * 46.
    new RegExp(String.raw`\b${AMOUNT_BY_N}\s*\*\s*\(?\s*n\b|\bn\s*\)?\s*\*\s*${AMOUNT_BY_N}\b`),
    // LIMIT_PER_PERSON * participants, perPersonCap * guests.
    new RegExp(String.raw`\b${CAP_PER_PERSON}\s*\*\s*\(?\s*${HEADS}|${HEADS}\s*\)?\s*\*\s*\(?\s*${CAP_PER_PERSON}`, 'i'),
    // VAT_BASE_CAP_PER_PERSON * anything, anything * representationVatPerPerson.
    new RegExp(String.raw`\b${VAT_PER_PERSON}\s*\*|\*\s*\(?\s*${VAT_PER_PERSON}`, 'i'),
  ],
  sanctioned: ['lib/vat/representation-cap.ts'],
}
