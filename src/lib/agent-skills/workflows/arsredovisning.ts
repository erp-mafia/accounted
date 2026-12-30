import { PROPOSALS_PLACE } from '@/lib/pending-operations/proposals-place'
import type { Skill } from '../types'

const body = `# Årsredovisning to Bolagsverket: Accounted

The whole årsredovisning of an aktiebolag, from a closed räkenskapsår to "registrerad" at Bolagsverket, tool by tool. You prepare and stage every step; a person approves each proposal in Accounted. Some acts are a person's own and no tool does them: every styrelseledamot and the VD sign the årsredovisning with BankID, a revisor signs the revisionsberättelse, the årsstämma decides, and a styrelseledamot or the VD signs the fastställelseintyg at Bolagsverket with BankID. You start those, tell the user exactly who does what, and follow them until they are done.

## The one rule: read the status first, and after every step

\`gnubok_get_arsredovisning_status({ fiscal_period_id })\` says where the årsredovisning stands and what comes next: \`next.step\`, \`next.by\` (agent: a tool stages it and a person approves; person: only a person can do it; bolagsverket: wait), \`next.tool\` and \`next.instruction\`. It also gives the deadlines (\`agm.due_by\`, \`filing.due_by\`) and \`app_url\`, the page in Accounted where a person acts. Follow \`next\` instead of guessing the order, and read the status again after each approval. Never tell the user the årsredovisning is filed before the status says the submission is \`registrerad\`.

## Step 0: Orient

1. **Company.** \`gnubok_list_companies\`; several: ask which, then pass that \`company_id\` on every call.
2. **Year.** \`gnubok_list_fiscal_periods\`: the period the user means, by its \`period_end\` (it may be a brutet räkenskapsår).
3. **Status.** \`gnubok_get_arsredovisning_status\`. If the year is not closed (\`next.action\` close_year), load \`year-end-close\` first and come back.
4. **K2 or K3.** \`gnubok_preview_arsredovisning\` returns \`report.accounting_framework\`; when \`framework_confirmed\` is false it is only the company default: ask the user which framework the year is prepared under. If their answer differs, stop: the year was closed under the stored framework, and a closed year's framework cannot change (ACCOUNTING_FRAMEWORK_PERIOD_CLOSED). Tell the user that changing it is a person's decision in Accounted, outside this flow, and go on only once the preview shows the framework they named. When the status says \`k3_draft_only\`, Accounted cannot lock this K3 document yet: tell the user that signing and filing happen outside Accounted, and stop there.

Then tell the user in two lines what you found and the deadlines: the årsstämma within six months of balansdagen, and the årsredovisning at Bolagsverket within a month after the stämma (ÅRL 8 kap. 3 §); one that has not arrived seven months after balansdagen costs a förseningsavgift (ÅRL 8 kap. 6 §).

## Step 1: Scope and company details

- \`next.action\` save_scope: ask each open scope question in the status \`blockers\`, one at a time, and stage the answers with \`gnubok_update_arsredovisning_compliance\`. An unanswered question stays null: false asserts that the condition does not apply.
- \`next.action\` fix_company: the name or säte the document prints is missing or wrong. Stage it with \`gnubok_update_company_settings\`; an org number or a räkenskapsår is corrected by a person in the settings.
- The säte (\`report.company.registered_office\` in the preview) is not something the company typed: Accounted fills it from SCB's register (Säteskommun) when the company is created, unless a person or an agent changed it since under Inställningar › Företaget › Företagsuppgifter. The årsredovisning states the seat registered with Bolagsverket. Tell the user what it prints and where it comes from, and have them check it against the bolagsordning; never take it over, or change it, unasked. \`gnubok_validate_arsredovisning\` answers \`registered_office.differs_from_register\` when the stored säte is another one than the register's, and a change that differs is staged with the note REGISTERED_OFFICE_DIFFERS_FROM_REGISTER in the preview's \`register_notes\`: show both to the user.

## Step 2: The content

1. \`gnubok_validate_arsredovisning({ fiscal_period_id, stage: "signing" })\`: every blocker, with its remediation. A blocker in the statements is fixed in the books (and, in a closed year, in the next year), never in the text.
2. Texts, through \`gnubok_update_arsredovisning_narrative\`; only the fields you send change:
   - the förvaltningsberättelse (\`description\`, \`important_events\`);
   - the board's proposed resultatdisposition (\`resultatdisposition\`, \`proposed_dividend\`): the user's decision, never yours (\`tax-planning\` helps them decide);
   - \`flerarsoversikt_years\`, the earlier years of the flerårsöversikt that are not in the books: \`overview_years.missing\` in the preview lists them, and the figures are those of each year's own adopted årsredovisning;
   - the disclosures (long-term debt, ställda säkerheter, eventualförpliktelser), a manual medelantal anställda, koncernförhållanden;
   - under K2 and K3, \`fixed_asset_note_rows\` for the anläggningstillgångar rows neither the register nor the ledger can tell apart;
   - under K3, \`note_overrides\` and \`disclosure_answers\`;
   - under K2, the two notes the user writes, in \`disclosure_answers\`: \`not.uppskrivningsfond\`, which the blocker AR-NOTE-REVALUATION-RESERVE asks for when the uppskrivningsfond changed in the year (ÅRL 5 kap. 11 §), and \`not.lan_ledande\`, lån till ledande befattningshavare (ÅRL 5 kap. 18 §);
   - under K2, the text of note 1 (redovisnings- och värderingsprinciper) in \`note_overrides.redovisningsprinciper_k2\`; it must still name årsredovisningslagen and BFNAR 2016:10;
   - under K2, no other note can be added and no other note text rewritten: the notes are the ones the K2 form defines, and the iXBRL filing is built from them. Ställda säkerheter and eventualförpliktelser print only when there is something to state. What a note cannot hold goes in the förvaltningsberättelse (\`description\`, \`important_events\`). Say so before you propose a note.
3. Answers the checks read (revisionsberättelse, deferred tax, dividend prudence and the like): \`gnubok_update_arsredovisning_compliance\`.
4. Write no fact the user did not give you. Ask for each one.
5. When validation is clean, show the user the document (\`gnubok_preview_arsredovisning\`, or the PDF link from \`gnubok_get_arsredovisning_files\`). Once they have read it, stage \`narrative_confirmed: true\` with \`gnubok_update_arsredovisning_compliance\`: their approval of that proposal is the confirmation. Confirm last: a later save of the texts withdraws it.

## Step 3: The board

- Every ordinarie styrelseledamot registered at Bolagsverket, and the VD if there is one, signs (ÅRL 2 kap. 7 §). \`gnubok_list_arsredovisning_signatories\` shows the roster.
- Add each missing person with \`gnubok_add_arsredovisning_signature\`, by the name registered at Bolagsverket. Names only: never ask for or pass a personnummer.
- Remove a signer added by mistake, or one no longer on the board, with \`gnubok_remove_arsredovisning_signature\` and the \`signature_id\` the roster lists. It works after a lock too: the locked version keeps its slots, and the person leaves the roster the next lock binds. The last signer on the roster is refused while the locked version has that person: add the person who signs instead first, then remove.
- The roster is always the whole list the next lock binds. After a version is locked, add only the person who is missing: everyone the locked version had stays on the roster. A person already on it is refused (ARSREDOVISNING_SIGNER_ALREADY_EXISTS). A change to the roster reaches the document when the roster is confirmed and a new version is locked.
- A revisor's slot is the revisor's påteckning, not a board signature.
- Ask the user to check the roster against the board registered at Bolagsverket, then stage \`signer_roster_confirmed: true\` with \`gnubok_update_arsredovisning_compliance\`.

## Step 4: Lock the version

- Stage \`gnubok_create_arsredovisning_version({ fiscal_period_id, action: "finalize", certificate_signer: { first_name, last_name, role } })\`. \`certificate_signer\` is the styrelseledamot or the VD who will sign the fastställelseintyg at Bolagsverket: ask the user who, and use the name and role from the roster.
- High risk: a person approves the lock in Accounted, and the approval freezes exactly the content the staging previewed. If the books or texts changed since, the approval is refused: stage it again.
- After approval: \`gnubok_list_arsredovisning_versions\` shows the version as \`ready_for_signature\`. \`gnubok_validate_arsredovisning_ixbrl\` checks the iXBRL file Bolagsverket will receive.
- To change anything after the lock, fix it and lock a new version: the new one supersedes the old.

## Step 5: The board signs (a person's act)

1. Stage \`gnubok_request_arsredovisning_signatures({ fiscal_period_id, version_id, signers: [{ signature_id, email }] })\`, with \`version_id\` = the status's \`version.annual_report_version_id\` and, per slot, where that signer's link goes. Ask the user for the addresses; a slot without one gets a link in the answer for the user to hand over. A person approves, and the links go out.
2. **Each signer signs with BankID through their own link.** No tool signs for anyone. The name on their BankID must match the name in the roster, or the signature is refused: fix the name on the roster as in Step 3 (add the signer under the corrected name, then remove the slot with the wrong name), have the roster confirmed, then lock a new version.
3. Follow with \`gnubok_get_signing_request({ signing_request_id })\` (the status gives \`signing_request.signing_request_id\`); \`gnubok_remind_signer\` sends a reminder.
4. A version is signed one way. Before you stage the request, ask whether every board member has a Swedish BankID. If one has none, or BankID signing is not available in this Accounted (the status then names a person step for the signatures, not \`gnubok_request_arsredovisning_signatures\`), the whole board signs this version on paper instead, and a person records each signature in Accounted (\`app_url\`). Once anyone has signed a version with BankID, the others sign it with BankID too: a signature recorded by hand is refused (ARSREDOVISNING_SIGNING_TRACK_MIXED), also after the request was cancelled. If someone then cannot sign with BankID, the board needs a new version, and a lock of unchanged content only gives this one back, its request still open. First stage \`signer_roster_confirmed: true\` again with \`gnubok_update_arsredovisning_compliance\`: the confirmation time is part of the locked content. Once that is approved, lock a new version as in Step 4. The new version supersedes this one and cancels its request, and the whole board signs the new one on paper.
5. If someone declines, the status's next action is \`resolve_decline\`. Find out why with the user first: \`gnubok_get_signing_request\` shows the reason given. If the årsredovisning stands, the status's instruction says how the others sign (a new request for them while BankID signing is open); if it must change, lock a new version.
6. With a revisor: once the board has signed, the next action is \`record_pateckning\`. When the status names \`gnubok_update_arsredovisning_compliance\`, stage \`auditor_opinion\` as the user reads it in the revisionsberättelse (and \`auditor_firm_name\` when a revisionsbolag is the revisor). Then a person records the revisor's påteckning in Accounted (\`app_url\`): no tool records it. The version is signed once every påteckning is recorded.

## Step 6: The årsstämma (a person's act)

- Within six months of balansdagen, the stämma adopts the resultaträkning and balansräkning and decides on the result: as the board proposed, or another decision.
- Where Accounted keeps the company's stämmor (the meeting tools are there and \`gnubok_list_corporate_meetings\` answers, not BOLAGET_DISABLED):
  - stage the årsstämma with \`gnubok_create_corporate_meeting({ kind: "arsstamma", fiscal_period_id, meeting_date })\`; it is prefilled from the årsredovisning;
  - record decisions with \`gnubok_record_corporate_decision\`, and hold it with \`gnubok_hold_corporate_meeting\`;
  - a person signs the minutes.
- **Always**, record the stämma on the årsredovisning: \`gnubok_update_arsredovisning_narrative\` with \`agm_date\` and \`agm_disposition_outcome\`: \`proposal_approved\`, or \`alternative_decision\` with the decision in \`agm_disposition_decision\`. The fastställelseintyg prints them when the årsredovisning is filed. The signed version does not change.

## Step 7: Book the stämma's decision

Last year's result sits on 2098 after the close. Book the decision on the stämma day, in the open year. Never book a dividend the stämma has not decided.

- **A dividend.** Where Accounted keeps the company's aktiebok (the dividend tools are there and answer, not BOLAGET_DISABLED):
  1. \`gnubok_create_dividend\`;
  2. \`gnubok_book_dividend\` (D 2098 / K 2898);
  3. \`gnubok_pay_dividend\` when it leaves the bank.
- **Otherwise** stage \`gnubok_create_voucher\` with D 2098 / K 2898, and the payout later D 2898 / K the bank account.
- **The rest of the result.** Stage \`gnubok_create_voucher\`, D 2098 / K 2091 for a profit, or D 2091 / K 2098 for a loss.
- Every voucher goes through the engine and a person approves it.
- A dividend is reported on a kontrolluppgift (KU31): \`gnubok_get_ku31_status\` shows what it still needs.

## Step 8: The files

\`gnubok_get_arsredovisning_files({ fiscal_period_id })\` gives links, never file contents:
- the PDF and the iXBRL of each version;
- the BankID-signed copy, and the file uploaded to Bolagsverket;
- the INK2 SRU files.

Give the user \`app_url\`: it opens in their browser when they are signed in, for the company active in their Accounted (a user with several companies switches to this one first). A \`download_url\` is for a client that fetches the file itself, with \`download_headers\`, and expires within the hour.

## Step 9: File with Bolagsverket

The status's file step says who files.

1. When \`next.by\` is \`agent\` and \`next.tool\` is \`gnubok_file_arsredovisning\`, Accounted files it with Bolagsverket: stage it with \`{ fiscal_period_id, annual_report_version_id }\` (the status's \`version.annual_report_version_id\`). The staging runs every check the filing makes; nothing is sent.
2. **Only the fastställelseintyg's signer can approve, signed in to Accounted:** the styrelseledamot or the VD named as \`certificate_signer\` at the lock. They need BankID linked to their Accounted login, and it must be the BankID that signed the version in their role. Tell the user who that is. A certificate signer without an Accounted login cannot approve: a person then files from the årsredovisning page (\`app_url\`).
   - The proposal files to the Bolagsverket environment the staging showed (\`environment\`, normally \`prod\`). If the installation files elsewhere by the approval, it is refused: stage a new one.
3. At approval Accounted may ask them to accept Bolagsverket's terms, or to read warnings from Bolagsverket's check. The proposal waits for their answer.
4. After the approval the årsredovisning is in their Eget utrymme at Bolagsverket, and Bolagsverket mails them.
5. **They sign the fastställelseintyg there with BankID.** Only then has Bolagsverket received it.
6. Follow with \`gnubok_get_arsredovisning_status\`: \`uploaded\` (waiting for the fastställelseintyg), then \`inkommen\`, then \`registrerad\`. A \`föreläggande\` is answered by the company at Bolagsverket.
7. An upload whose outcome is unknown: never file again. Ask the user to open the filing step in Accounted (\`app_url\`).
8. When \`next.by\` is \`person\` and \`filing.connected_filing.enabled\` is false, Accounted does not file this årsredovisning (\`filing.connected_filing.reason\` says why); the filing tool then answers EXTENSION_DISABLED or BOLAGSVERKET_NOT_RELEASED. Tell the user to file it outside Accounted, with the fastställelseintyg signed by a styrelseledamot or the VD, by \`filing.due_by\`; the filing step on the page (\`app_url\`) describes filing on paper.
9. When \`next.by\` is \`person\` otherwise, the board did not sign with BankID in Accounted: a person files from the årsredovisning page (\`app_url\`).

## Step 10: INK2

The inkomstdeklaration is separate from the årsredovisning, and goes to Skatteverket:
- \`gnubok_get_ink2_declaration({ period_id })\` shows INK2, INK2R and INK2S with the skattemässiga justeringar and warnings. Not every INK2S row is computed, and the description says which rows the SRU file does not carry. Filöverföring takes the whole return from the file, so a return that needs any of them is filed in Skatteverket's e-tjänst Inkomstdeklaration 2, 3 och 4 instead of uploading the files.
- The SRU files come from \`gnubok_get_arsredovisning_files\`.
- The user uploads them in Skatteverket's filöverföring. The upload is an utkast: the return counts as filed only once it is signed on Mina sidor (by a firmatecknare who signs alone, the vd or the deklarationsombud).
- Once the user says it is signed, tick the deadline off with \`gnubok_complete_deadline({ deadline_id, is_completed: true })\` (\`gnubok_list_deadlines\` lists it).

## Rules

- You stage; a person approves in Accounted. If your connection cannot approve, the proposal waits under ${PROPOSALS_PLACE}: say so.
- Never sign, attest a signature, or do a BankID act for anyone, and never ask for a personnummer.
- Never invent a text, a name, a date or an amount: ask.
- Never tell the user the årsredovisning is filed before the status says so, and never file twice.
- Account numbers are strings. Every voucher balances.

## Report at the end

In the user's language:
- **Done**: what was staged and approved.
- **Waiting for a person**: who, what, and where (a link, a mail from Bolagsverket).
- **Next**: the status's next step and the deadlines.

## Tools

- \`gnubok_get_arsredovisning_status\`: where it stands, the next step, deadlines
- \`gnubok_list_companies\`, \`gnubok_list_fiscal_periods\`: orientation
- \`gnubok_preview_arsredovisning\`, \`gnubok_validate_arsredovisning\`: the document and its checks
- \`gnubok_update_arsredovisning_narrative\`: texts, notes, disclosures, the årsstämma's date and decision
- \`gnubok_update_arsredovisning_compliance\`: scope answers and the confirmations
- \`gnubok_update_company_settings\`: the name and säte the document prints
- \`gnubok_list_arsredovisning_signatories\`, \`gnubok_add_arsredovisning_signature\`, \`gnubok_remove_arsredovisning_signature\`: the board
- \`gnubok_create_arsredovisning_version\`, \`gnubok_list_arsredovisning_versions\`, \`gnubok_validate_arsredovisning_ixbrl\`: the lock
- \`gnubok_request_arsredovisning_signatures\`, \`gnubok_get_signing_request\`, \`gnubok_remind_signer\`: BankID signing
- \`gnubok_list_corporate_meetings\`, \`gnubok_create_corporate_meeting\`, \`gnubok_record_corporate_decision\`, \`gnubok_hold_corporate_meeting\`: the årsstämma, where the company keeps its stämmor in Accounted
- \`gnubok_create_dividend\`, \`gnubok_book_dividend\`, \`gnubok_pay_dividend\`, \`gnubok_create_voucher\`, \`gnubok_get_ku31_status\`: booking the decision
- \`gnubok_get_arsredovisning_files\`: links to the PDF, iXBRL, signed and filed copies and the SRU files
- \`gnubok_file_arsredovisning\`: filing with Bolagsverket, approved by the fastställelseintyg's signer
- \`gnubok_get_arsredovisning_filing_status\`: the Bolagsverket submission
- \`gnubok_get_ink2_declaration\`, \`gnubok_list_deadlines\`, \`gnubok_complete_deadline\`: INK2
- \`gnubok_list_pending_operations\`: what waits for approval

A staged write your client does not list in tools/list goes through \`gnubok_stage_tool({ tool, arguments })\`; an unlisted read goes through \`gnubok_call_tool\`.
`

export const arsredovisningSkill: Skill = {
  slug: 'arsredovisning',
  name: 'Årsredovisning to Bolagsverket',
  summary:
    'AB årsredovisning from a closed year to registered at Bolagsverket: texts, board, lock, BankID signing, årsstämma, booking the decision, filing. Follows gnubok_get_arsredovisning_status.',
  tags: ['yearly', 'arsredovisning', 'bolagsverket', 'arsstamma', 'signing', 'filing', 'compliance'],
  body,
  tier: 'workflow',
  applicability: { entity_type: 'AB' },
}
