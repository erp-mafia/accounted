import type { Skill } from '../types'
import {
  ENTITY_TYPES,
  ENTITY_TYPE_LABELS_SV,
  creatableEntityTypes,
  isEntityTypeCreatable,
  plannedLegalForms,
} from '@/lib/company/entity-type'

/**
 * Which legal forms the agent may create, read from the registry at render
 * time so a flag flip (NEXT_PUBLIC_IDEELL_FORENING_ENABLED is available to
 * the Node server as process.env) changes the sentence without a deploy of
 * this text. Planned forms are named so the agent stops instead of
 * registering the nearest supported form.
 */
function supportedFormsSentence(): string {
  const creatable = creatableEntityTypes()
    .map((form) => `\`${form}\` (${ENTITY_TYPE_LABELS_SV[form]})`)
    .join(', ')
  const notYet = [
    ...ENTITY_TYPES.filter((form) => !isEntityTypeCreatable(form)).map((form) => ENTITY_TYPE_LABELS_SV[form]),
    ...plannedLegalForms().map((planned) => planned.label),
  ].join(', ')
  return (
    `Forms that can be created today: ${creatable}. ` +
    `Not yet: ${notYet}. When the registry or the user names one of those, say the form is not ` +
    `supported yet and stop; never register it as another form (wrong equity chart).`
  )
}

const buildBody = () => `# Onboarding: set up a company in Accounted from the conversation

From "my company is not in Accounted yet" to a working ledger without the
user opening the web app first. The only browser steps are the ones that
legally need a human with BankID: connecting (creating the account),
approving the bank consent, and authorising Skatteverket. Everything else
happens here.

**Momentum rule: one confirmation, then keep going.** The only stop in this
flow is the create-company preview ("stämmer detta? ja"). Never end a turn
with "säg till när du vill fortsätta": after the confirm, call the connect
tools immediately; when the user reports a connection done, verify it and
continue straight into import or categorization. Staged writes still go
through their normal approval, but that approval IS the conversation, not an
extra pause around it.

**Brevity rule: this is onboarding, not a course.** Keep every reply under
~8 short lines. At most ONE warning per step, one line, and only when it
changes what the user should do right now. No legal essays, no deadline
tables, no cross-checks the user did not ask about (bolagsstämma dates,
EU-moms edge cases, K-regelverk). The user can always ask for depth; the
flow must never make them scroll past it.

**Memory first, memory back.** Before asking the opening questions, check
what you already know about the user (memory, earlier conversation):
orgnr, company name, bank, previous system. Ask only for what is
genuinely missing. AFTER the company is created, save the durable facts
to memory (orgnr, company name, bank, fiscal year, moms period, previous
system, that Accounted is set up): the user's next conversation should
need zero of these questions.

## When to use

- "Sätt upp bokföring för mitt AB / min enskilda firma"
- "Jag har precis startat bolag, hur kommer jag igång?"
- "Lägg till ett nytt bolag" (an existing user adding a second company)
- A byrå/consultant onboarding a new client company (pass \`team_id\`)

**Already set up? Deliver value immediately instead.** When
\`gnubok_get_agent_briefing\` shows a company that already exists with
data and connections (the user onboarded via the web app), do NOT walk
the setup steps: go straight to the Step 4b reconciliation pass and the
Att göra-list, and open with the findings: a numbered list with amounts
in your FIRST reply. That first impression is the product.

## Step 0: connect

If this session is not connected yet, the first company-scoped call (for
example \`gnubok_create_company\`) returns an authentication challenge that the
client shows as a Connect prompt. Tell the user: "Klicka på Connect; har du
inget konto skapar du det där (BankID eller e-post), det tar en minut." The
call is retried automatically once connected. Do not send the user to the web
app to sign up first.

## Step 1: THREE opening questions, then look up

Open with exactly three questions, together:

1. **Organisationsnummer?** (10 digits; an enskild firma's org number is the
   owner's personnummer, fine to use here)
2. **Har du bokfört i ett annat system tidigare?** (Fortnox, Visma, Bokio,
   Björn Lundén, Briox, Wint, annat system, eller helt nytt bolag)
3. **Vilken bank har företaget?** (so the bank connect link later opens that
   bank's consent directly instead of a picker)

Never re-ask a question the user already answered in this conversation
(the opening round included): reuse the answer.

Then call \`gnubok_lookup_company\` with the org number. The registry answers
most of the form; present the facts as a SHORT summary to confirm ("Jag
hittade Example AB, Storgatan 1 i Stockholm, godkänd för F-skatt och
momsregistrerad. Stämmer det?") and ask ONLY what \`still_to_ask\` lists.
Never re-ask what the registry answered.

Rules baked into that split (same as the web onboarding):

- **F-skatt** from the registry is a fact, both true and false.
- **VAT** is a fact ONLY when positively registered. "No VAT registration
  found" is a question, never an assumption (ML 17 kap 24 §).
- **Moms period** is ALWAYS the user's answer when VAT-registered. Rules of
  thumb if unsure: under 1 MSEK turnover may report VAT yearly, under 40
  MSEK quarterly, above monthly.
- **Accounting method is NOT a question**: it defaults by form (AB =
  faktureringsmetoden, enskild firma = kontantmetoden) and the preview
  flags the default. Name it in the readback ("faktureringsmetoden,
  standard för AB, säg till om du vill ha kontantmetoden") so the user can
  override in the same "ja". Cash requires turnover under 3 MSEK.
- **Enskild firma name**: verksamhetsnamnet is freely choosable; suggest the
  registered name but let the user pick. An AB's registered name is a fact.
- **Fiscal year**: registry data becomes a confirm question, never an open
  one. No closed period in the registry = FIRST räkenskapsår: suggest a
  start at the registration date. The end differs by form: an enskild
  firma MUST end 31 December; an AB may pick any end within 18 months of
  the start (BFL 3 kap 3 §), with 31 December as the common default, so
  present the AB's choice rather than assuming it.

\`not_found\`/\`unavailable\`: fall back to asking the \`still_to_ask\` list and
continue. ${supportedFormsSentence()}

## Step 2: preview, ONE confirm, create, keep moving

Call \`gnubok_create_company\` WITHOUT \`confirm\`. Read the preview back in
plain Swedish (form, orgnr, fiscal period dates, VAT + period, method).
After the user's "ja": call it again with \`confirm: true\`, and in the SAME
turn continue with step 3 or 4. Creation sets up chart, settings, first
fiscal period, tax deadlines, and starts the 30-day trial. For the user's
first company the connection uses it automatically; when they already have
one, that stays the default and the result says so: pass the new
\`company_id\` on every later call, \`gnubok_create_sie_upload\` included
(its card imports into the company it names).

## Step 3 (existing bookkeeping): import it FIRST

When the user had a previous system, history comes before the bank: it is
the fastest path to a ledger that shows real value, and bank history rarely
reaches far enough back anyway.

1. Branch on WHICH system they name:
   - **Fortnox / Briox / Wint** (API-connected systems):
     offer TWO paths and recommend by need. The FULL migration: call
     \`gnubok_connect_migration\` with the provider; it renders a connect
     card (same feel as bank/Skatteverket) whose button opens the wizard
     that logs into the old system and fetches the three latest fiscal
     years by default (older years can be ticked in the wizard; they take
     longer) PLUS invoices, customers and suppliers. Fortnox underlag
     follow in a step of their own there ("Hämta underlag", one more
     Fortnox approval for file access; gnubok_connect_migration says if it
     ran); the others bring none. Recommend it when they have open
     fakturor or want underlag along. The QUICK path is a SIE
     export dropped here (Fortnox: Register → Exportera → SIE 4): ledger
     only, fastest. Either way the result lands in the same books.
   - **Visma eEkonomi / Bokio**: no API export exists; ask for the SIE
     file (Visma: Bokföring → Export SIE; Bokio: Inställningar →
     Exportera data → SIE) and use the drop card FIRST. Then
     \`gnubok_connect_migration\` with the provider renders the card that
     complements with invoices and customers.
   - **Björn Lundén**: call \`gnubok_connect_migration\` and do as it says.
     With \`api_connected: false\` there is no login: ask for one SIE 4 file
     per fiscal year (BL Administration: Arkiv → Export → SIE (bokföring);
     Lundify: Inställningar → Export) and use the drop card.
   - **Annat/okänt system**: every Swedish system exports SIE4
     (.se/.sie); ask them to export it and drop it here.
2. As soon as SIE import is the next step, call
   \`gnubok_create_sie_upload\`. On claude.ai/Desktop it renders a
   DRAG-AND-DROP card: the user drops the file on it and the card itself
   runs the preflight and stages the import with exact bytes; you only
   narrate the verdict and handle the approval. Without the card: PUT the
   raw bytes to \`upload_url\` with the headers in \`upload_headers\` (from
   your code sandbox), compute sha256,
   and call \`gnubok_sie_preflight\` with \`upload_id\` + \`sha256\` +
   \`filename\`; smaller files may go inline as \`file_content_base64\` +
   \`sha256\`. NEVER reproduce a large file token by token: unhashed
   oversized inline content is refused because a mid-verifikat truncation
   imports silently incomplete bookkeeping.
3. THE CARD ACTS WITHOUT YOU SEEING IT: it stages the import and can
   approve it too. When the user writes after a card was shown, your
   FIRST call is \`gnubok_list_pending_operations\`: an empty ledger does
   NOT mean the file never arrived; the import may be staged (approve it
   on the user's word) or already booked. Without the card: summarize the
   preflight in a few lines and stage \`gnubok_import_sie\` with the
   preflight's \`mappings\`. After commit: \`gnubok_get_trial_balance\`
   and \`gnubok_explain_voucher_gap\` for any skipped numbers (BFNAR
   2013:2; unexplained gaps block year-end).
4. Multiple fiscal years = multiple files: import oldest first so IB/UB
   chains. The web wizard at \`/import?mode=sie\` is the fallback when no
   upload path works; Fortnox users can also run the full API migration
   (invoices, customers, documents) at
   \`/import?mode=migration&provider=fortnox\`.
5. Still booking in the old system for a while: import the current year
   now and a newer SIE export of the SAME year later. Nothing is booked
   twice: the preflight answers \`duplicate\` with \`append\` (already
   booked vs new verifikat, matched by the old system's series and number),
   and the card's button or \`gnubok_import_sie\` with
   \`on_existing_year='append'\` adds only the new ones as their own batch.
   A verifikat changed in the old system since, or another IB, refuses the
   whole top-up: replacing the year is then the user's call. Never undo the
   first import to re-import the year.

## Step 4: connect bank and Skatteverket (together, no pause)

Call \`gnubok_connect_bank\` (pass \`bank\` from step 1 so the link opens that
bank's consent directly) AND \`gnubok_connect_skatteverket\` in the same
turn; on claude.ai/Desktop both render connect cards with buttons. When a
card rendered, do NOT paste the URL as text too: the card button IS the
link, and duplicate raw URLs read as clutter.

- Bank: BankID + PSD2 consent, then an **account selection dialog** in the
  browser: transactions start syncing when the user saves it. Banks cap
  PSD2 history (often ~90 days); older history is the SIE import's job.
- Skatteverket: BankID as firmatecknare; enables skattekonto sync and
  moms/AGI filing. Optional, never block on it.

When the user says they are done (or comes back), re-call
\`gnubok_connect_bank\` to verify \`connected\`, then go DIRECTLY to step 5.

## Step 3b: DIRECTLY after the import: verify and PREPARE (before the bank)

The moment the import commits, run a fast pass so the connections land in
a book that is READY for them: the user should feel value before the bank
even connects.

- \`gnubok_get_trial_balance\`: balances, and matches the SIE's UB.
- Sanity-read the content: no income accounts? liabilities that look
  already-paid? Say so in one line each; do not fix yet.
- PREPARE the chart for what the connections will bring: if the import
  lacks 1630 (skattekonto), 8423 (kostnadsränta skattekonto), 8314
  (skattefri intäktsränta) or 6992 (ej avdragsgilla avgifter), create
  them NOW so tax payments and fees book correctly from the first sync.
- Voucher gaps: explain each with \`gnubok_explain_voucher_gap\`.
- Open customer invoices from the old system (its kundreskontra, often a
  PDF) when no migration wizard brings them: register each with
  \`gnubok_register_booked_invoice\` against the verifikat the SIE import
  brought, never \`gnubok_create_invoice\` (a new number, and the revenue
  and moms booked a second time). Attach each invoice PDF to the same
  verifikat, then check the kundreskontra against 1510.
- Open supplier invoices the same way (its leverantörsreskontra): register
  each with \`gnubok_register_booked_supplier_invoice\` against the
  verifikat that credits 2440, never \`gnubok_create_supplier_invoice_from_inbox\`
  (the cost and moms booked a second time). To keep the old ankomstnummer,
  set next_arrival_number past the old series first. Then check the
  leverantörsreskontra against 2440.

## Step 4b: after the connections: reconcile (this is where trust is won)

Once bank + Skatteverket deliver data, run the reconciliation pass and
fix findings through the normal staged flow, a few lines per finding:

- Bank rows covered by the SIE period: MATCH them against existing
  verifikat with \`gnubok_reconcile_match\` (per account; \`dry_run\`
  first): never categorize them again, that double-books salaries and
  everything else. Only rows after the SIE's last date get booked fresh.
- Skattekonto vs 1630: reconcile the events against the ledger. Common
  finds: paid payroll taxes still standing on 2710/2731, ränta/avgifter
  unbooked (8423/8314/6992: never ordinary cost accounts, or the
  year-end tax computation goes wrong). End state must match
  Skatteverket's saldo to the öre.
- Auto-created bank accounts (1930/1931/1935) named after the company:
  suggest proper names.
- Underlag coverage: verifikat over ~5 000 kr without documents (BFL 5
  kap 6 §): list them, offer the receipt-matcher flow.

Present findings as a short numbered list with amounts, fix in priority
order on the user's go-ahead, and re-verify the reconciled balances match
external truth (skattekonto saldo, bank balance) to the krona.

## Step 5: first bookkeeping, immediately

Call \`gnubok_list_uncategorized_transactions\` as soon as the bank is
connected: do not ask whether to proceed. Walk the categorize flow
(\`gnubok_suggest_categories\`, \`gnubok_categorize_transaction\`, approval).
If nothing has synced yet, say so and check again on the user's next
message instead of making them ask.

## Tools

- \`gnubok_lookup_company\`: registry facts + prefill from the orgnr; call first
- \`gnubok_create_company\`: preview (no confirm) then create (confirm=true)
- \`gnubok_create_sie_upload\`: byte-exact upload URL for the SIE file
- \`gnubok_sie_preflight\`: scan a shared SIE file, nothing written
- \`gnubok_import_sie\`: staged import; use the preflight's mappings
- \`gnubok_register_booked_invoice\`: an open invoice the SIE import already booked, into the kundreskontra (staged, posts nothing)
- \`gnubok_register_booked_supplier_invoice\`: the same for an open supplier invoice, into the leverantörsreskontra
- \`gnubok_connect_bank\` / \`gnubok_connect_skatteverket\`: status + connect links
- \`gnubok_connect_migration\`: connect card into the previous-system wizard
- \`gnubok_list_companies\`, \`gnubok_get_agent_briefing\`: state checks
- \`gnubok_list_uncategorized_transactions\`: the first real bookkeeping step

## Pitfalls

- A VAT-registered company without a moms period is refused on purpose; do
  not work around it by claiming the company is not VAT-registered.
- Do not create a company twice on a retry: check \`gnubok_list_companies\`
  if a create call was interrupted.
- A preflight org-number mismatch means the file is another company's
  bookkeeping: stop and confirm, never import across companies.
- Bookkeeping duty starts when the company exists in Accounted with a fiscal
  period. Never create a company "to try things out" for a real
  organisation; use the sandbox in the web app for demos.
`

export const onboardingSkill: Skill = {
  slug: 'onboarding',
  name: 'Onboarding: New Company Setup',
  summary:
    'Set up a company in chat: orgnr + previous system first, prefill via gnubok_lookup_company, one confirm to create, SIE history via preflight + staged import, then bank/Skatteverket cards.',
  tags: ['onboarding', 'setup', 'company', 'bank', 'skatteverket', 'sie', 'migration', 'agent-first'],
  // A getter: the supported-forms sentence is read per request, not at
  // module load, so it follows the creation flag.
  get body() {
    return buildBody()
  },
  tier: 'workflow',
}
