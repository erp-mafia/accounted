# `src/lib/invariants`

Shared **product contracts**: the formats and bounds that more than one consumer
must agree on, with the reason for each rule recorded next to it.

## What belongs here

A rule belongs here only when consumers **outside the owning module** need the
identical invariant to validate input or to generate compatible output.

Our consumers are the web app, the public `/api/v1` surface, the MCP server, the
SIE importer and exporter, and the Skatteverket-bound generators (AGI, SRU,
iXBRL). When two of those disagree about what a valid value looks like, the
disagreement is invisible until a customer's filing fails.

## What does not belong here

- **Rules specific to one module.** They stay in that module.
- **General helpers.** `src/lib/utils.ts`, `src/lib/money.ts`.
- **Database questions.** "Is this account in the company's chart?" is
  `src/lib/bookkeeping/account-validation.ts`, not a format rule.
- **Business rules.** "Is this fiscal year open?" is a period question.

## Naming

The name must make the owning concept explicit. `isAccountNumber`, not
`isValidNumber`. Two rules in here share a byte-identical regex (`account-number`
and `fiscal-year` are both `/^\d{4}$/`) and mean entirely different things: the
names are the only thing keeping a call site honest, so they carry the weight.

## Layout

| File | Owns |
|---|---|
| `org-number.ts` | Swedish organisationsnummer / personnummer: the one 10-digit key, Luhn, whose number it is (legal or natural person), when two numbers are one, Skatteverket 12-digit conversion |
| `personal-number-shape.ts` | A personnummer or samordningsnummer where an organisationsnummer belongs: where it may be stored, where it is masked |
| `person-name.ts` | A person's full name in one field split into given names and surname, in the company register's order ("Lindqvist, Karl Erik") or the written one: iXBRL, KU20/KU31, BankID signing, the employee import |
| `account-number.ts` | BAS account number format (4 digits, always a string) |
| `iso-date.ts` | `YYYY-MM-DD` shape, plus a real-calendar-date check |
| `clock-time.ts` | A time on the clock, `HH:MM` or `HH:MM:SS`: one that exists |
| `fiscal-year.ts` | Four-digit räkenskapsår key |
| `postal-code.ts` | Swedish postnummer: five digits, optionally "123 45" (the activation form and INFO.SRU) |
| `vat-number.ts` | EU VAT number format per member state (VIES prefix): the VIES pre-check, the readers of a seller's VAT number off a document and the buyers in the periodisk sammanställning |
| `reference-number.ts` | Payment references, order and article numbers as documents state them: when two are equal, when a text names one, and what is written where there is none |
| `storable-text.ts` | Text from outside the database can hold: no control characters, no half surrogate pair. For what is read and listed, never for an original |
| `zod.ts` | Zod primitives built from the rules above, for API schemas |

`zod.ts` is separate so that consumers which do not use Zod (the MCP server,
report generators) can import a rule without pulling the dependency in.

## Adding a rule

1. Write the rule and the **reason** in the docblock. A rule without a recorded
   reason gets re-litigated or worked around within a quarter.
2. Export a pure validator (primitives in, boolean or `null` out).
3. Add the Zod primitive to `zod.ts` if an API surface needs it.
4. Replace the hand-rolled copies. `npm run check:guards` tracks how many remain
   and fails if the count goes up.
