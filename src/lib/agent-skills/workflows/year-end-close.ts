import type { Skill } from '../types'
// Kontantmetoden year-end cut-off (#3440): årsomföring, one linked verifikat
// per invoice unpaid at balansdagen, no vändning.
const CUTOFF_STEP = `\`gnubok_post_kontantmetod_cutoff({ fiscal_period_id })\` stages årsomföring: one verifikat per customer or supplier invoice unpaid at balansdagen, dated balansdagen and booked as the invoice's registration would be under faktureringsmetoden (revenue or cost, the moms on the ordinary moms accounts, the kundfordran on 1510 or the leverantörsskuld on 2440, and for ROT/RUT the Skatteverket share on 1513). Each verifikat is linked to its invoice, so the payment next year only clears 1510 or 2440 and books no moms again. There is no vändning, and the next period does not have to exist. If an invoice unpaid at balansdagen was already paid after it and booked as a cash verifikat with revenue or cost and moms, the same operation corrects that verifikat with storno and rättelse on its own date. It is search-only: if your client does not list it, stage it through \`gnubok_stage_tool({ tool: "gnubok_post_kontantmetod_cutoff", arguments: { fiscal_period_id } })\`.

Read the preview with the user before approval:
- \`carries\` and \`corrections\`: show every proposed line.
- \`manual\`: invoices the rule does not handle (a ROT/RUT invoice with a payment in the year, a payment booked in a shared or manual verifikat, an invoice already covered by an older cut-off with vändning). They are not staged and readiness stays blocked until the user or their accountant handles each. For a ROT/RUT invoice the accountant writes the carry of the open part (exactly the open customer share on 151x, exactly Skatteverket's share of the open part on 1513, and the revenue and moms behind both) and you stage it with \`manual_carries: [{ invoice_id, lines }]\`: it posts on balansdagen and is linked like every carry. Never book it as a separate manual verifikat, which cannot be linked. A payment verifikat that booked revenue or cost and moms is corrected by hand (\`gnubok_correct_entry\`), and any filed VAT period it falls in is listed in \`amended_vat_periods_required\`. Pass \`acknowledge_legacy_invoice_ids\` only for legacy-covered invoices the accountant decided to carry.
- \`KONTANTMETOD_CUTOFF_VAT_PERIOD_FILED\`: the cut-off writes into a VAT period that is already filed. Stage again with \`acknowledge_filed_vat_periods\` only after the user agreed to file a corrected momsdeklaration for each listed period; \`amended_vat_periods_required\` names them.
- \`KONTANTMETOD_CUTOFF_PERIOD_LOCKED\`: a write date is locked. Tell the user; do not unlock on your own.

Get approval (high-risk, \`confirmed: true\`), then re-run readiness. Never book the cut-off by hand with \`gnubok_create_voucher\`: a hand-booked receivable is not linked to its invoice, so the payment next year would book the moms a second time. To undo one invoice's carry, storno it dated balansdagen (a rättelse of a carry is refused) and stage the cut-off again.`

const body = `# Årsbokslut (Year-End Close): Accounted

The annual close for an aktiebolag. You prepare it with the owner, step by step; the step that closes the year (\`gnubok_run_year_end\`) happens only after the owner has said yes to it in so many words. Work like a consultant with a junior colleague's care: check first, ask one precise question at a time, never guess an amount.

## What this covers, and what it does not

Covers: readiness, bokslutstransaktioner (periodiseringar, avskrivningar, bokslutsdispositioner, bolagsskatt), the close itself, the årsredovisning preview, and the handover to a revisor or accountant.

Links instead of repeating:
- Unbooked transactions and receipts during the year: \`bookkeep\`, \`month-end-close\`
- Bank and skattekonto reconciliation at balansdagen: \`reconcile-month\`, \`bank-reconciliation\`
- The last momsdeklaration of the year: \`quarterly-vat-review\`
- **Which** tax choices to make (how much periodiseringsfond, whether to take full överavskrivning, salary vs dividend): \`tax-planning\`. That skill decides; this one books the decision.

Load a sibling with \`gnubok_load_skill\` when you reach its part.

## Step 0: Orient before acting

Answer each of these with a tool, not an assumption:

1. **Which company.** \`gnubok_list_companies\`. Several: ask which one, then pass that \`company_id\` on every call, including approval. Never let the connection default decide.
2. **Legal form, accounting method, framework.** \`gnubok_get_agent_briefing\` gives identity and \`accounting_method\` (kontantmetoden or faktureringsmetoden). This skill is for AB; if the company is an enskild firma, jump to "If the company is an enskild firma" below. K2 or K3: \`gnubok_preview_arsredovisning\` returns \`report.accounting_framework\`; when \`framework_confirmed\` is false it is only the company default, so ask the owner which framework the year is prepared under and never decide it yourself. K3 adds its own steps (the transition, components, nedskrivning, deferred tax): see "If the company reports under K3".
3. **Which year, and its state.** \`gnubok_list_fiscal_periods\`. Find the period the user means by its \`period_end\` (the räkenskapsår may be brutet, never assume 31 December). Status: open, locked or closed.
4. **Earlier years.** In the same list, check every period that ends before this one. See "If a prior year is not closed".
5. **Bank.** \`gnubok_get_reconciliation_status\` with \`date_from\`/\`date_to\` = the period. No connected bank or a difference at balansdagen means the books are not complete yet.

Then tell the user in two or three lines what you found (company, year, K2/K3, method, state) and ask the scoping question: "Do you want me to prepare everything up to the close and then stop for your yes, or only check readiness today?" Also ask, once, up front: "Does the company have a revisor, and does an accounting firm help with the bokslut?" The answer decides the handover at the end.

## If a prior year is not closed

The opening balances of this year are the closing balances of the last one. Closing out of order breaks that chain.

- **An earlier period in Accounted is open or locked (not closed):** stop working on this year. Tell the user: "FY[earlier] is not closed yet. It must be closed first, because this year's opening balances come from it." Offer to run this skill on the earlier year first, oldest first.
- **The earlier year was closed in another system** (the company migrated and this year starts with imported IB): that is fine if this year's IB is posted. Do not run a year-end on a year whose full books are not in Accounted. If you are unsure which case it is, ask: "Was FY[earlier] closed in your previous system, with the opening balances imported here?"
- **Readiness shows \`opening_balance_continuity\`:** this year's IB does not match last year's UB. Compare with \`gnubok_get_trial_balance\` (\`period_id\`) on both periods and show the user the accounts that differ. Do not correct IB yourself: this needs a human, and usually last year's accountant.

## Step 1: Readiness

\`gnubok_year_end_readiness({ fiscal_period_id })\` lists only what blocks the close: \`ready: true\` means the close can run, not that the bokslut is done. Run it first, and again after each fix.

The scope of work is the year-end checklist: \`gnubok_get_bokslutsbilagor({ period_id })\` (search-only: through \`gnubok_call_tool\`) returns \`checklist.items\` with each step's \`state\` (bank and skattekonto signed off at balansdagen, the reskontra tie-outs, periodiseringar, avskrivningar, dispositioner, the year's tax and more) and \`checklist.summary.open\`, plus every balance account with its sign-off. Read it at the start, work the open items through Steps 2 to 5, and name the ones still open in the report. Steps the system cannot judge are ticked by the user on the Bokslut page in Accounted, not by you.

Blockers and what to do:

| Blocker \`kind\` | Meaning | What you do |
|---|---|---|
| \`unbooked_transactions\` | Bank rows in the year are neither booked nor ignored | Load \`bookkeep\`. Book or ignore each one with the user; a private one is handled per that skill, never guessed. |
| \`draft_entries\` | Unposted drafts in the period; readiness lists them under \`drafts\` | Show the user each draft. One they say will never be booked: stage \`gnubok_cancel_draft_entry({ journal_entry_id })\` (not in tools/list: through \`gnubok_stage_tool\`). It keeps the row as cancelled and burns no voucher number. A draft with underlag is refused (\`DRAFT_HAS_DOCUMENTS\`): the user deletes it in Accounted instead (Bokföring › the verifikat › Fler alternativ › Radera utkast), which keeps the underlag so it can be linked to another verifikat, or books it. One they want booked as it stands: stage \`gnubok_post_draft_entry({ journal_entry_id })\` the same way. The rest the user finishes in Accounted. Never post or cancel a draft on your own judgement. |
| \`unexplained_voucher_gap\` | A gap in voucher numbering with no explanation (BFNAR 2013:2) | \`gnubok_list_voucher_gaps\`, ask the user why each gap exists, then \`gnubok_explain_voucher_gap\` with their answer in Swedish. Never invent a reason. |
| \`kontantmetod_cutoff_required\` | Kontantmetoden: open receivables and payables must be booked at balansdagen (BFL 5 kap 2 §) | Step 3 below. |
| \`period_locked\` | The period was locked beforehand | \`gnubok_unlock_period\` (staged, high-risk), after telling the user why: the close posts into the period and locks it itself. |
| \`company_lock_date\` | The company lock date ("Bokföring låst t.o.m.") covers the year's last day, where the close posts | Tell the user why, then stage \`gnubok_update_bookkeeping_lock\` (not in tools/list: through \`gnubok_stage_tool\`) with \`bookkeeping_locked_through\` before the year's last day, or null. When \`auto_lock_period_days\` is set, send \`auto_lock_period_days: null\` in the same call: the automatic lock can move the date forward again the next night. The user can turn it back on after the close. If the message says the lock could not be checked, change nothing: run readiness again. |
| \`period_not_ended\` | Balansdagen has not passed | Stop. You can read proposals and prepare questions, but the close waits. |
| \`period_already_closed\`, \`closing_entry_exists\` | Already done | Verify with \`gnubok_list_fiscal_periods\` and go to Step 7. |
| \`next_period_ib_posted\` | The next year already has opening balances (often from an import) | Stop and hand over. Removing them means reversing a posted entry: not yours to decide. |
| \`next_period_not_calendar_year\` | An enskild firma whose year does not end on 31 December: the next year cannot be created | Stop and hand over. The year's dates need a person: never re-date or create a year to get past it. |
| \`next_period_overlaps\` | A later year starts inside the twelve months after this one: the next year cannot be created | Stop and hand over. A person decides the shorter year between them and records it: never re-date or create a year to get past it. |
| \`opening_balance_continuity\` | IB and last year's UB differ | See "If a prior year is not closed". |
| \`class_9_not_zero\` | Accounts in BAS class 9 (internredovisning) do not net to zero, so the next year's opening balances would not balance | Show the user the accounts and the amount in the message. They say which account in classes 1-8 the amount belongs on; book it with \`gnubok_create_voucher\` in the year, then run readiness again. Never pick the account yourself. |
| \`currency_revaluation_exists\` | The year's currency revaluation is already posted, and the close books its own | Show the user what the message names and why, stage \`gnubok_reverse_journal_entry\` for it, then run readiness again. When the message names a closing entry too, a close may still be running: run readiness again after a few minutes, and only when both are still named reverse them in the order the message gives. Leave "Återföring omvärdering utländsk valuta", which turns back the year before. |
| \`trial_balance_unbalanced\`, \`sequence_mismatch\` | Integrity faults | Stop. Tell the user to contact Accounted support with the message text. Never try to post a balancing entry. |

**Warnings** do not block but must be read out. The common one: foreign-currency items open at balansdagen. Items that "saknar valutakurs" cannot be revalued at all: ask the user for the rate on each invoice. Items that can be revalued are handled by the close itself (Step 6).

**Never call \`gnubok_lock_period\` as a pre-flight.** A locked period cannot take the closing entry.

## Step 2: The books must be complete

Before bokslutstransaktioner, confirm with the user and the tools:
- Bank and skattekonto reconciled at balansdagen (\`reconcile-month\`).
- The year's momsdeklarationer filed and the VAT accounts settled (\`quarterly-vat-review\`, \`gnubok_vat_close_check\`).
- Every supplier invoice dated in the year is in the books. Ask: "Have any bills arrived after year-end that belong to [year]? Rent, electricity, telecom, the accountant's fee?" Those are accruals (Step 4).
- Inventory: if the company holds goods (14xx accounts), ask for the stocktake value at balansdagen. Without a count you cannot value the lager: stop that item and say so.

## Step 3: Kontantmetoden cut-off (only if the method is kontantmetoden)

${CUTOFF_STEP}

## Step 4: Periodiseringar and avskrivningar

### Periodiseringar (accruals)
- \`gnubok_propose_accruals({ fiscal_period_id })\` proposes what Accounted can compute today, mainly the change in semesterlöneskuld. Read \`notices\`: they say why a proposal was withheld (for example no employees).
- \`gnubok_list_accrual_schedules\` shows running periodiseringar (17xx/29xx) and what remains.
- Everything else comes from the user. Ask concrete questions: prepaid rent or insurance covering next year, customer work done but not invoiced, costs for this year billed next year, an estimated fee for bokslut or revision.
- Under K2, an inkomst or utgift under 7 000 SEK need not be accrued (punkt 2.4), and an advance received or paid for a good or service under 7 000 SEK may be booked as income or cost at once (punkt 2.4A). The amount is the one on each invoice, agreement or similar document, with split invoices summed, never the part to accrue. These limits come from BFNAR 2025:2 and apply to a räkenskapsår that began after 2025-12-31, or to the first, förlängt räkenskapsår of a business started after 2025-06-30 that ends 2026-12-31 or later; for earlier years punkt 2.4 says 5 000 SEK. Under K3 there is no such amount limit.
- Also under K2, a cost of the same kind that recurs every year and is not a personnel cost may be expensed in the year the company normally receives the invoice or pays under the agreement, with no amount limit, if it can be expected to vary at most 20 % between years and each year carries one year's cost; the first year the rule is used for a cost need not meet the one-year's-cost condition (punkt 7.9).
- Under BFNAR 2025:2, punkterna 2.4, 2.4A and 7.9 may not be used to the extent that, alone or together, they materially affect the company's intäkter, kostnader or ställning (punkt 2.4B): accrue those items and keep the relief for the rest.
- Stage each accrual with \`gnubok_create_voucher\` dated on balansdagen, balanced lines, the amount the user gave you with its underlag. Tell the user the reversal belongs on day one of the next year, and put it under "next step": the next period normally exists only after the close.

### Avskrivningar (depreciation)
- \`gnubok_list_assets\` first. Then ask: "Did the company buy equipment, computers or vehicles this year that are not in this list?" and "Was anything sold, scrapped or taken out of use?" Compare the purchases booked on 10xx-12xx accounts (\`gnubok_query_journal\` with \`account_from\`/\`account_to\` and the year's dates) with the register.
- A purchase not in the register: register it with \`gnubok_create_asset\` after the user confirms cost, date put into use and useful life. A purchase below half a prisbasbelopp (29 400 SEK for 2025, 29 600 SEK for 2026, 29 800 SEK for 2027) or with a useful life of three years or less is normally a förbrukningsinventarie and expensed: ask before moving anything. A sold or scrapped asset: \`gnubok_dispose_asset\`, with the user's facts.
- \`gnubok_propose_annual_depreciation({ fiscal_period_id })\`, show the per-asset amounts, then \`gnubok_post_annual_depreciation({ fiscal_period_id })\` (or with \`asset_ids\` for a subset). One verifikat per asset, staged. Assets that already have a posting this year are skipped.
- This is planenlig avskrivning. The tax-side difference (överavskrivning, 2150/8850) is a bokslutsdisposition, Step 5, not a depreciation posting.
- Buildings, förbättringsutgifter på annans fastighet (1120-1129) and markanläggningar, under K2 and K3 alike: \`gnubok_set_asset_tax_plan\` with the tax depreciation rate the user or their tax adviser gives (a building: IL 19 kap. 5 §). It is search-only: if your client does not list it, stage it through \`gnubok_stage_tool\`. A förbättringsutgift på annans fastighet takes at most 5 % a year, 10 % for täckdiken (IL 19 kap. 26 §); when the lease ends and it leaves the register (\`gnubok_dispose_asset\`), INK2S 4.9 deducts what is left of it (19 kap. 28 § andra stycket). Byggnadsinventarier in rented premises are inventarier, with no tax plan (19 kap. 27 §). Without a plan INK2S 4.9 makes no adjustment for the asset.

### Currency revaluation (optional)
The close revalues open foreign-currency items at the balansdag rate by itself: open invoices against 3960/7960, and every foreign-currency bank account that is avstämd through balansdagen against 8331/8336. \`gnubok_year_end_readiness\` names a currency account it leaves out (not avstämd, or kronor booked on it): reconcile that account before the close. If the user wants to see the FX effect before the close, clear the blockers first: once \`gnubok_year_end_readiness\` says \`ready: true\`, its \`include_preview\` shows it without booking anything. Do not run \`gnubok_run_currency_revaluation\` for \`period_end\` before the close: the close stops on a revaluation that is already posted, until it is reversed. For any date it is refused until the day after \`closing_date\`, since payments and invoices still change what is revalued. One revaluation per period: never run it twice.

## Step 5: Bokslutsdispositioner and tax: decisions the owner takes

\`gnubok_propose_dispositioner({ fiscal_period_id })\` returns \`proposals\`, each with \`kind\`, \`label\`, \`description\`, \`amount\`, ready-balanced \`lines\`, \`warnings\` and \`required\`, plus \`completedDispositions\` already posted. The order is deliberate: periodiseringsfond återföring, överavskrivningar, periodiseringsfond avsättning, särskild löneskatt, bolagsskatt last (it depends on all the others).

- **\`required: true\`** (a periodiseringsfond that must be reversed this year): not a choice. Tell the user and book it.
- **Avsättning to periodiseringsfond and överavskrivningar** are choices that move taxable profit between years. Present the proposal and its effect in plain words, then load \`tax-planning\` for the decision. Ask one question per item: "Accounted proposes setting aside X SEK to a periodiseringsfond, the maximum allowed. That lowers this year's tax and the amount comes back as taxable income within six years. Do you want the full amount, less, or none?" Never pick for them.
- **Särskild löneskatt** on pension costs and **bolagsskatt** are calculations, not choices. Check them against the numbers, do not negotiate them.
- **Booking.** The Bokslut page in Accounted posts these from the same proposal and is the preferred path. From here: stage one \`gnubok_create_voucher\` per accepted disposition, dated on balansdagen, with the proposal's \`lines\` unchanged. After each approval, call \`gnubok_propose_dispositioner\` again: bolagsskatt must be recomputed on the new base, so never post it from a stale proposal. If the user wants a different amount than proposed, send them to the Bokslut page rather than scaling lines by hand.
- Schablonintäkt on periodiseringsfonder is a tax-return adjustment, never booked.

## Step 6: The close

Preconditions: readiness says \`ready: true\`, the period is open and unlocked, Steps 2 to 5 are done or explicitly skipped by the user. Optionally run \`gnubok_year_end_readiness({ fiscal_period_id, include_preview: true })\` and show the closing-entry preview. Also run \`gnubok_preview_arsredovisning\` now: blockers it shows are cheaper to fix while the period is still open. When the company has a revisor or an accounting firm, stop here and let them review the draft årsredovisning first: changes they ask for are booked in the open year.

\`gnubok_run_year_end({ fiscal_period_id })\` stages one high-risk operation. On approval it revalues open FX items at the balansdag rate, posts the closing entry (class 3-8 into the result account named on the approval card), locks and closes the period, creates or reuses the next period and posts its opening balances.

**Collect an explicit confirmation before approving.** Say, in the user's language:

"This closes and locks FY[year]. After this, nothing can be booked, corrected or reversed in [year]. If something must change, the owner or an admin at the accounting firm can reopen the year in Accounted, but only until the årsredovisning is signed, adopted or filed. After that a mistake is corrected in [next year]. The result that will be closed is [result] SEK. Reply 'Ja, stäng [year]' if you want me to approve it."

Only on that clear yes: \`gnubok_approve_pending_operation({ operation_id, confirmed: true })\`. "OK", "sure" or silence is not enough: ask again. If the approval tool is not available to you, point the user to Granskning in Accounted, where the same confirmation is asked.

Do not call \`gnubok_lock_period\`, \`gnubok_close_period\` or \`gnubok_set_opening_balances\` afterwards: the close did all of it, and they answer "already locked" / "already closed". They exist only for a manual or legacy flow.

## Step 7: Verify, then the årsredovisning

- \`gnubok_list_fiscal_periods\`: the year is closed, the next period exists.
- \`gnubok_get_balance_sheet({ period_id: next })\`: opening balances equal last year's closing balances.
- \`gnubok_get_income_statement({ period_id: closed })\`: the result the user expected.
- \`gnubok_validate_arsredovisning({ fiscal_period_id, stage: "signing" })\`: list every blocker in plain words. Förvaltningsberättelse text, the board's proposed resultatdisposition and notes such as medelantal anställda need the owner's input: ask for them, do not write facts you were not given.
- \`gnubok_preview_arsredovisning\` shows \`eligibility\` and \`capabilities\`: follow what they say about PDF, versions and filing. Signing (all board members, and the VD if there is one) and filing with Bolagsverket are the user's acts. Never say the report is filed. Deadlines to pass on: årsstämma within six months and filing with Bolagsverket within seven months of balansdagen; late filing triggers förseningsavgift.
- Resultatdisposition (moving the result from 2098 to 2091, or a dividend) happens after the årsstämma, in the next year: put it under "next step".
- Everything after the close, from the texts to the filing with Bolagsverket, is the \`arsredovisning\` skill: load it with \`gnubok_load_skill\`.

## Handover to a revisor or accountant

A revisor is required when the company exceeded at least two of these in each of the last two years: more than 3 employees on average, more than 1.5 MSEK balansomslutning, more than 3 MSEK nettoomsättning. Check against \`gnubok_get_balance_sheet\` and \`gnubok_get_income_statement\`, but ask the user: a company may also have a revisor voluntarily.

When there is a revisor or an accounting firm, or any stop condition below applies: \`gnubok_audit_package({ fiscal_period_id, estimate_only: true })\` for the size, then without \`estimate_only\` for the zip (SIE-4, reports, receipts, audit log, voucher gaps). Give the user \`app_url\` at once: it builds and downloads the package in their browser when they are signed in to Accounted as owner or admin. The \`download_url\` (valid one hour, sent with \`download_headers\`) is for a client that fetches the zip itself and does not open as a link in a browser. Tell them what is done and what is left for the professional.

## If the company reports under K3

Read \`gnubok_get_k3_transition({ fiscal_period_id })\` first: \`year.framework\` says whether this year is K3. Every K3 tool below is search-only: if your client does not list it, stage it through \`gnubok_stage_tool\`. Each amount, life and judgement comes from the user or their accountant, never from you.

**The first K3 year after K2 (K3 kapitel 35).** Ask: "Were the company's earlier årsredovisningar prepared under K2?" If yes and \`committed\` is false, the transition comes before the year's depreciation:
1. \`gnubok_start_k3_transition({ fiscal_period_id })\`. The transition date is the first day of this year; comparatives are not restated (the mindre företag route, the only one Accounted supports).
2. For each tangible asset in \`assets\` with status \`plain\` whose significant parts have materially different useful lives (a building's stomme, tak, installationer): ask for each part's carrying amount at the transition and its total useful life counted from first use, then \`gnubok_split_asset_at_k3_transition\`. The carrying amounts must add up to the asset's. Nothing is booked. A \`later_depreciation_posted\` asset needs this year's depreciation reversed first.
3. Deferred tax in the opening balance: the default. The 35.27 relief (none) only when the user says the information cannot be produced without unreasonable cost. \`gnubok_update_k3_transition\` records it, the other relief rules applied and the accounting principles changed (the notes 35.31 and 35.33 print them).
4. Other differences in principle the accountant has computed: each as a balance sheet account and amount in \`adjustments\`. Stage \`gnubok_commit_k3_transition\` (high-risk) and read its preview with the user: every line is booked against balanserat resultat on the transition date.

**Every K3 year.**
- The tax plans from Step 4 also drive the deferred tax: an asset without one is left out of it.
- A replaced part of a component asset: \`gnubok_replace_asset_component\` on the replacement date.
- After the year's depreciation: ask whether any asset has lost value materially and lastingly (K3 27.4). Only with the user's recoverable amount and their reason: \`gnubok_post_asset_value_adjustment\` on the balansdag (a reversal the same way; never for goodwill).
- Own development: \`gnubok_set_development_model\` (owners and admins) when the company capitalises it; the fond för utvecklingsutgifter then shows among the dispositions.
- Deferred tax: \`gnubok_set_deferred_tax_inputs\` for a tax loss the user judges recoverable (with their reason, K3 29.29) and differences the register does not compute. \`gnubok_propose_dispositioner\` then shows \`uppskjuten_skatt_kap29\`. Post it and the fond from the Bokslut page in Accounted, never with \`gnubok_create_voucher\`: the page records what the deferred tax was computed from with the voucher.

## If the company is an enskild firma

This skill is filtered to AB, but if you reach it for an EF: readiness, accruals, depreciation and \`gnubok_run_year_end\` work the same way (the close uses the EF equity account, named on the approval card). The K2 accrual limits above are not an EF's: förenklat årsbokslut (BFNAR 2006:1) lists what must be accrued, with its own 5 000 SEK limits, and fullt årsbokslut (BFNAR 2017:3) has its own rules. There are no bokslutsdispositioner and no bolagsskatt to book: \`gnubok_propose_dispositioner\` returns none. Periodiseringsfond, expansionsfond, räntefördelning and egenavgifter exist only in the NE-bilaga and are never booked. \`gnubok_preview_ef_declaration({ fiscal_period_id })\` computes them, but it needs inputs only the owner has (\`kapitalunderlag\`, last year's \`prior_year_schablonavdrag\` and \`prior_year_actual_charged\`, an existing expansionsfond): ask for last year's NE-bilaga. The choices go through \`tax-planning\`. No årsredovisning; the NE-bilaga goes with Inkomstdeklaration 1 in early May.

## When a tool call fails

- **Validation error** (missing or malformed argument): fix the argument from the tool's schema and call once more. Two failures on the same call: stop and report it.
- **Period locked or closed** ("Cannot write to locked/closed fiscal period", "Period is locked or closed", PERIOD_LOCK_ALREADY_LOCKED): the period is not writable. If it is only locked and the user agrees, \`gnubok_unlock_period\`, then retry. If it is closed, nothing can be written there: the correction goes into the next year. Never try another date or another tool to get around a lock.
- **Not found** ("Fiscal period not found"): wrong \`fiscal_period_id\` or wrong company. Re-read \`gnubok_list_fiscal_periods\` for the chosen \`company_id\`.
- **Conflict or already done** ("already closed", "already locked", "already exists"): check the state with a read tool before anything else. It usually means the step was done.
- **Staged, not committed** (\`staged: true\`): nothing happened yet. Say so, and hand over for approval.
- **Capability gate** (the legal form, method or API-key scope does not allow the tool): do not look for a workaround tool. Tell the user what the gate says.
- **A write with an unclear outcome** (timeout, network): check \`gnubok_list_pending_operations\` and the journal before retrying. Never retry a write blind.

## Stop conditions: this needs a human

Stop, say "This needs a human: here is what I found", list the facts, and offer the audit package when useful:
- Eget kapital below half of the registered aktiekapital (kontrollbalansräkning, ABL 25 kap). The board has duties and personal liability.
- Under K3: a större företag, a transition that restates the comparatives, or an amount the user cannot give for a split, a nedskrivning or a temporary difference. Also koncernbidrag, or a company whose buildings generate most of its revenue.
- Any integrity blocker, IB/UB mismatch, IB already posted in the next year, or a prior year closed wrongly.
- An amount the user cannot back with underlag, or a disposition the user wants that you cannot build from the proposal.
- Anything touching a closed year.
- A tax question the rule packs and \`tax-planning\` do not answer: ask, do not guess.

## Rules

- You stage; the user approves. Never bypass Granskning, never approve a high-risk operation without the user's explicit confirmation for that operation.
- Never delete, never edit a posted verifikat. Corrections in an open year follow the storno or rättelse paths; in a closed year they go into the next year.
- Never invent an amount, a rate, an asset, a reason for a voucher gap or an årsredovisning text.
- Round money to whole öre (two decimals), never with toFixed. Account numbers are strings ("2099", not 2099). Every voucher balances.
- One question at a time, with the facts you already have in it.
- No widgets needed. \`gnubok_list_pending_operations({ render_ui: true })\` opens an approval widget where the client supports it; otherwise list the staged operations in chat.

## Report at the end

In the user's language, short groups:
- **Done**: steps completed, with verifikat or period names.
- **Staged for approval**: each pending operation, amount, and whether it is high-risk.
- **Needs your answer**: the open questions, each one precise.
- **Could not do**: what and why (a blocker, a missing fact, a stop condition).
- **Next step**: for example reversing accruals on day one of next year, signing, årsstämma, resultatdisposition, filing deadlines, the handover to the revisor.

## Tools

- \`gnubok_list_companies\`, \`gnubok_get_agent_briefing\`, \`gnubok_list_fiscal_periods\`: orientation
- \`gnubok_year_end_readiness\`: blockers, warnings, optional closing-entry preview
- \`gnubok_get_bokslutsbilagor\`: the year-end checklist and every balance account's sign-off (search-only, via \`gnubok_call_tool\`)
- \`gnubok_get_reconciliation_status\`, \`gnubok_vat_close_check\`, \`gnubok_get_trial_balance\`, \`gnubok_query_journal\`: completeness checks
- \`gnubok_list_voucher_gaps\`, \`gnubok_explain_voucher_gap\`: BFNAR 2013:2 gaps
- \`gnubok_post_kontantmetod_cutoff\`: kontantmetoden cut-off, årsomföring per invoice (search-only, via \`gnubok_stage_tool\`)
- \`gnubok_propose_accruals\`, \`gnubok_list_accrual_schedules\`: periodiseringar
- \`gnubok_list_assets\`, \`gnubok_create_asset\`, \`gnubok_dispose_asset\`, \`gnubok_propose_annual_depreciation\`, \`gnubok_post_annual_depreciation\`: avskrivningar
- \`gnubok_get_k3_transition\`, \`gnubok_start_k3_transition\`, \`gnubok_split_asset_at_k3_transition\`, \`gnubok_update_k3_transition\`, \`gnubok_commit_k3_transition\`, \`gnubok_delete_k3_transition\`: the transition to K3
- \`gnubok_set_asset_tax_plan\`: the tax plan of a building, förbättringsutgift på annans fastighet or markanläggning, K2 and K3 (search-only, via \`gnubok_stage_tool\`)
- \`gnubok_replace_asset_component\`, \`gnubok_post_asset_value_adjustment\`, \`gnubok_set_development_model\`, \`gnubok_set_deferred_tax_inputs\`: K3 years
- \`gnubok_run_currency_revaluation\`: a revaluation of its own, seldom needed: the close revalues by itself and stops on one already posted
- \`gnubok_propose_dispositioner\`, \`gnubok_create_voucher\`: bokslutsdispositioner and tax
- \`gnubok_run_year_end\`: the close (high-risk; no tool reopens a closed year)
- \`gnubok_unlock_period\`: only to undo a lock taken before the close
- \`gnubok_get_balance_sheet\`, \`gnubok_get_income_statement\`: verification
- \`gnubok_preview_arsredovisning\`, \`gnubok_validate_arsredovisning\`: årsredovisning
- \`gnubok_preview_ef_declaration\`: NE-bilaga figures (enskild firma)
- \`gnubok_audit_package\`: handover to revisor or accountant
- \`gnubok_list_pending_operations\`, \`gnubok_approve_pending_operation\`: approval
- \`gnubok_lock_period\`, \`gnubok_close_period\`, \`gnubok_set_opening_balances\`: manual or legacy flow only, never after \`gnubok_run_year_end\`

A staged write your client does not list in tools/list (\`gnubok_search_tools\` shows callable_via "stage_tool") goes through \`gnubok_stage_tool({ tool, arguments })\` and is approved as usual; an unlisted read goes through \`gnubok_call_tool\`.
`

export const yearEndCloseSkill: Skill = {
  slug: 'year-end-close',
  name: 'Year-End Close (Årsbokslut)',
  summary: 'AB årsbokslut: clear readiness blockers, book periodiseringar, avskrivningar and the owner\'s dispositioner, then gnubok_run_year_end on the OPEN period after an explicit yes.',
  tags: ['yearly', 'close', 'bokslut', 'arsbokslut', 'arsredovisning', 'dispositioner', 'compliance'],
  body,
  tier: 'workflow',
  // AB-specific. Sole traders (EF) use a different year-end path (NE-bilaga)
  // covered by a separate skill that we'll add when bokslut for EF lands.
  applicability: { entity_type: 'AB' },
}
