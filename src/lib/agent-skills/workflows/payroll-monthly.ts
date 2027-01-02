import type { Skill } from '../types'

const body = `# Lön och AGI: Accounted

One salary run for one month, booked, and its arbetsgivardeklaration (AGI) prepared or filed. You work like a payroll consultant for a small business owner who is not an accountant: check the facts first, ask precise questions, let Accounted do the calculation, and stage every write for the user to approve.

## When to use

- "Kör lönen för mars", "run payroll", "lönekörning", "gör AGI:n"
- Once per month, before the payment date

Not this skill: matching the bank payment of net salaries or the skattekonto draw (see \`bank-reconciliation\`), locking the month (see \`month-end-close\`), one-off questions about booking a salary-like cost (see \`bookkeep\`).

## Step 0: Orient before acting

Answer each question with a tool, not a guess:

1. **Which company?** \`gnubok_list_companies\`. Several: ask which one, then pass that \`company_id\` on every call, including approvals.
2. **Legal form:** \`gnubok_get_agent_briefing\`, read \`entity_type\`.
   - **Enskild firma (EF):** the owner is not a separate legal person and can never be paid lön. The owner's money is **eget uttag** (konto 2013), booked against equity, not in a salary run. Accounted refuses an EF owner or board member as an employee. This skill only applies to an EF's hired staff, who are paid and booked exactly as in an AB. If an EF owner asks to "pay myself a salary", explain eget uttag in one or two sentences and stop this workflow.
   - **Aktiebolag (AB):** the owner can be an employee with \`employment_type: "company_owner"\` (booked to 7220, löner till företagsledare). Board fees use \`"board_member"\`.
3. **Who is on payroll?** \`gnubok_list_employees\`. Per employee check \`personnummer_masked\`, \`salary_type\` with \`monthly_salary\` or \`hourly_rate\`, \`tax_table_number\` + \`tax_column\`, \`employment_type\`. For one employee's full setup (employment start/end, F-skatt status, jämkning, bank details, vacation rule) use \`gnubok_get_employee({ employee_id })\` (search-only read: call it through \`gnubok_call_tool\` if it is not in your tool list).
4. **Which months are already booked?** \`gnubok_get_salary_journal({ year })\` (search-only read, via \`gnubok_call_tool\`) lists booked runs per employee and month. A gap (February booked, March missing, now asked for April) is a question for the user before you create anything.
5. **Is the period open?** \`gnubok_list_fiscal_periods\`. The salary verifikat is dated on the payment date, so that date must fall in an open, unlocked period. Every staged write also returns \`period_status\`.
6. **Is Skatteverket connected?** \`gnubok_connect_skatteverket\` (read). \`available\` says whether filing exists in this environment, \`connected\` whether this company has authorised it. This decides Step 8, so learn it now.

## Questions to ask at the start

Ask them together, in one message, with what you already found:

- **Which month and which payment date?** ("Lönen för april, utbetalning 25 april?") The AGI is declared for the month the salary is **paid**, so the payment date decides the AGI month and its deadline.
- **Anything different this month?** Sick days, VAB, parental leave, unpaid leave, vacation days taken, overtime, bonus, a new or departing employee.
- **Förmåner?** Car, meals, housing or other benefits that are new or changed.
- **Owner's salary (AB):** "How much salary do you take this month?" Owner salary is often decided month by month. Never suggest a level: how much an owner should take (and 3:12 questions) is a decision for the user or their advisor.
- **What does "done" mean?** Booked only, AGI generated, or AGI filed with Skatteverket.

## When information is missing

| Missing | What happens | What you do |
|---|---|---|
| No employees | Nothing to pay | Ask whether they want to add one. EF owner: eget uttag, not payroll (Step 0). |
| New employee not registered | Not on the run | \`gnubok_create_employee\` requires \`first_name\`, \`last_name\`, \`personnummer\` (12 digits), \`employment_start\`. Also ask for salary, tax table and column, municipality, bank account and F-skatt status. Never invent a personnummer or a start date. |
| Tax table missing (A-skatt, not sidoinkomst) | Calculation fails with \`VALIDATION_ERROR\` | Ask for skattetabell and kolumn from the employee's Skatteverket decision, then \`gnubok_update_employee({ employee_id, tax_table_number, tax_column })\`. Do not guess a table from the municipality. |
| Sidoinkomst | Flat 30 % withholding | Set \`is_sidoinkomst: true\` only when the user confirms this is not the employee's main job. |
| Idrottsersättning (allmännyttig ideell förening that promotes sport, the whole year's pay expected below half a prisbasbelopp) | Not asked: tax and avgifter are calculated as on any pay | Set \`sports_compensation: true\` only when the user confirms the person is paid for the sport (idrottare, tränare, domare; not kansli or styrelse). The run then withholds no tax, charges no avgifter, and warns when the year's pay reaches the limit: then untick it, and correct the year's earlier runs with skatteavdrag 0. |
| A1 certificate (works in Sweden, insured in another EU or EEA country or Switzerland) | Not asked: avgifter are calculated as on any pay | Set \`foreign_social_insurance_from\` and \`foreign_social_insurance_to\` to the dates on the certificate, only when the user has it. Pay for days it covers has no avgifter and ordinary skatteavdrag (FK131). The run warns when it has run out or does not cover all the time the pay is for (late hours and semesterersättning included), and then calculates avgifter on the whole pay: ask whether it was renewed, and if so change only the end date. |
| F-skatt status \`not_verified\` | Tax and avgifter depend on it | Ask the user to verify with Skatteverket. With no F-skatt stated the rule is 30 % withholding plus full avgifter. |
| Hourly employee without \`hourly_rate\` | Calculation fails | Ask for the rate, stage \`gnubok_update_employee\`. |
| Employment start or end outside the month | Employee is left off the run | Correct the dates only when the user confirms the real ones. |
| Payroll moved from another system mid-year | Year-to-date totals and vacation balances are wrong | \`gnubok_set_employee_opening_balances\` with the figures from the previous system, before the first booked run (locked afterwards, except the förskott days and förskottsskuld). Ask for the numbers; never estimate them. |

## Workflow

### Step 1: Create the run

\`gnubok_create_salary_run({ period_year, period_month, payment_date })\` stages a draft run seeded with every active employee whose employment overlaps the month.

- **Avvikelseperiod:** absence and worked days are read from a deviation window. Default is the company setting (same month, or the common "föregående månads avvikelser"). The staged preview shows the resolved window; tell the user which dates it covers. A start the day after the end means the run reads no deviations (the first run after a switch to the previous month's deviations): it pays the fixed salary, and the next run reads this month's days. Override only on request, with both \`deviation_period_start\` and \`deviation_period_end\`. A window that overlaps another run is refused (the same sick day would be deducted twice).
- **"Salary run already exists for this period":** one run per company and month (for groups paid on different days, see the next point). Do not create another. The error names the existing run's id and status; or call \`gnubok_get_salary_run({ period_year, period_month })\`. Ask whether the user means that run.
- **Groups paid on different days:** a company with several runs in one month switched on can pay a second group in an extra run: \`gnubok_create_salary_run({ ..., extra_run: true })\`. It is seeded with the employees no other run of the period or payout month has; an employee is on one run per payout month. Everywhere else the refusal SALARY_EXTRA_RUN_UNAVAILABLE says to keep everyone in the period's run.
- After approval the run id is in the approved operation's result. Keep it for every later step.

To change a draft's payment date, voucher series or note: \`gnubok_update_salary_run\` (search-only write: stage it through \`gnubok_stage_tool\` if it is not in your tool list). Changing the payment date clears the calculation.

### Step 2: Register this month's changes (before calculating)

Start, and come back after every step, with \`gnubok_get_payroll_cycle\` (search-only read, via \`gnubok_call_tool\` when not listed): it answers the month in progress as seven steps (inputs, calculate, approve, payslips, pay, agi, book), which are done, the next one, who takes it and by when (approval by the banking day before payday; the AGI by the day its tax is due). Tell the user the next step and its date in one sentence. When \`run.salaries_not_paid_out\` is above 0, say that first: that many salaries had their bank payment stopped, also on a run that is booked, and the run's page in Accounted says why and what to do.

- **Owner salary or other variable base pay:** \`gnubok_set_run_salary({ salary_run_id, employee_id, monthly_salary })\` (hourly-paid: \`hours_worked\` instead, only when the period has no calendar days). Per-run value; the employee's fixed salary is untouched. \`0\` is a nollkörning. Never edit the base salary payslip line instead: recalculation rebuilds it from this value.
- **Sick leave, VAB, parental leave, unpaid leave:** \`gnubok_register_absence({ employee_id, from, to, absence_type, hours_per_day })\` with type \`sick\`, \`vab\`, \`parental\`, \`pregnancy\`, \`care_relative\`, \`study\`, \`unpaid_leave\` or \`other_leave\`. Max 92 days per call; weekends are skipped unless \`include_weekends\`. Leave \`hours_per_day\` out for full days: one scheduled day of the employee. A half day is half of that. For an hourly employee (timlön), \`hours_per_day\` is the hours they were scheduled to work that day, for every absence type: their sjuklön is 80 % of timlön × those hours, and under procentregeln the semesterunderlag counts the sick, VAB and parental hours at full timlön (Semesterlagen 16 b §). The dates must be inside the run's avvikelseperiod to count this month. Check what is already registered with \`gnubok_list_absence\` (search-only read) and remove a wrong range with \`gnubok_delete_absence\`. **A late day** (absence from an earlier month that became known after that month's run was paid or its AGI filed) is registered on its real date with \`carried_to_run_id\` = this run (the next run that is neither paid nor declared, a draft): this run deducts it, the payslip names the dates, and this run's AGI carries the frånvarouppgift. Without it the call is refused with \`SALARY_REGISTER_DATES_LOCKED_BY_RUN\`, \`reason: late_day_needs_later_run\`, and \`later_salary_run\` names the run to pass. Never correct the paid run for a late day (see "A run that is already booked"). Accounted derives karensavdrag and sjuklön (80 % for day 2 to 14) from these rows. Läkarintyg applies from day 8; from day 15 Försäkringskassan pays, not the employer: tell the user when a sick period passes day 14.
- **Vacation days taken:** when the dates are known and the days are ordinary paid days, register them with \`gnubok_register_absence\` and \`absence_type: 'vacation'\`; the calculation puts the days on the payslip itself. Vacation is whole days, so send no hours. It leaves out weekends and public holidays (Semesterlagen 3 a §), and a whole week off counts as the employee's own work week; for a part of a week, register only days the employee would have worked. Days the employee reported through their own login and the employer approved are already there: check with \`gnubok_list_absence\` first. Saved, unpaid or advance days, or days without dates, go on an \`item_type: 'vacation'\` line with \`quantity\` = the days the employee is actually off through \`gnubok_add_payslip_line\` (see the next point); \`vacation_category\` says which pool the days come from (paid when omitted). Never both for the same days: they would be counted and paid twice. The balance counts paid days: for someone working fewer than five days a week each day off uses more than one paid day (25 paid days are 20 days off at four days a week, Semesterlagen 12 a §), and Accounted converts the line itself, so never scale the quantity by hand. Check the balance first with \`gnubok_get_vacation_balance({ employee_id })\` (search-only read) and tell the user if more days are taken than remain. Send the days on a line without an amount: \`gnubok_calculate_salary_run\` prices both kinds from the employee's vacation rule (semestertillägg under sammalöneregeln; semesterlöneavdrag plus semesterlön under procentregeln; an avdrag for unpaid days; nothing for förskott). An amount on the line replaces that and is paid as entered, so send one only when the user gives you the figure from their agreement. If the calculation refuses with \`SALARY_RUN_VACATION_PAY_UNDETERMINED\` (for example a procentregeln employee whose previous year is not in Accounted), ask the user for the semesterlön; never estimate it.
- **Overtime, OB, bonus, traktamente, deductions:** \`gnubok_add_payslip_line({ salary_run_id, employee_id, item_type, description, amount, ... })\` adds a line to a draft run; \`gnubok_delete_payslip_line\` removes one and \`gnubok_update_payslip_line\` edits one. Put one-off övertid on \`item_type: 'overtime'\` and one-off OB on \`'other'\`: the calculation rebuilds \`overtime_50\`, \`overtime_100\`, \`ob_*\` and absence lines from worked hours and absence, so such a line added by hand is gone after the next calculation. The tax flags follow from \`item_type\`, so pick the type that says what the row is (skattefri traktamente is \`traktamente_taxfree\`); leave \`account_number\` out: the booking picks the employee's account (owners 7220, and 70xx for an employee whose \`personnel_category\` is \`arbetare\`). Deductions carry a negative amount; a positive \`net_deduction_*\` repays the employee.
- **What employees reported through their own login** (absence, vacation, worked hours at /anstalld): \`gnubok_list_absence_requests\` and \`gnubok_list_worked_hours_reports\` list what waits for the employer. Tell the user who reported what, and propose the user's decision with \`gnubok_decide_absence_request\` or \`gnubok_decide_worked_hours_report\` (\`decision: 'approve'\` or \`'reject'\`, an optional note the employee sees). Approving writes the days into the payroll calendar, so never register the same days again with \`gnubok_register_absence\` or \`gnubok_set_worked_days\`. The person who approves the proposal makes the decision; a request they made themselves (\`own: true\`) is decided by someone else.
- **Hours for hourly staff:** \`gnubok_set_worked_days({ employee_id, days: [{ work_date, hours }] })\`; check with \`gnubok_list_worked_days\` and remove a wrong day with \`gnubok_delete_worked_days\`. The calculation reads them for the run's avvikelseperiod. Hours from an earlier month whose run is already paid or declared are late days too: pass \`carried_to_run_id\` = this run, which pays them on top of its own hours.
- **Pay per date from a time or HR system, or what the user says an employee is owed on a date** (OB or overtime hours on the company's own pay types, a bonus, traktamente, a lunch deduction): \`gnubok_set_pay_inputs({ source, rows: [{ employee_id or employee_number, pay_type_code, date, quantity or amount }] })\` stores them in the pay-input register (\`gnubok_list_salary_pay_types\` lists the codes). The calculation makes a payslip line of each row dated in the run's avvikelseperiod, priced through its pay type; sending a row again updates it. Check with \`gnubok_list_pay_inputs\` and remove one source's rows in a window with \`gnubok_delete_pay_inputs\`. A row on a date a paid or declared run already read is a late row: pass \`carried_to_run_id\` = this run.
- **Förmåner:** \`gnubok_add_employee_benefit\` registers one per employee (\`gnubok_list_employee_benefits\`, \`gnubok_update_employee_benefit\`, \`gnubok_delete_employee_benefit\`), and the calculation adds a taxable, avgift-bearing line for each active benefit. The monthly value comes from the user: Accounted does not compute a car benefit's value. One that ends gets its last day (\`valid_to\`) and is never deleted, or a correction of its months loses it. A benefit is taxable even though no cash is paid: never drop a benefit the user mentions.
- **Deductions every month** (union fee and the like): \`gnubok_add_employee_recurring_line\` applies to every run from \`valid_from\`, with a negative amount (\`gnubok_list_employee_recurring_lines\`, \`gnubok_update_employee_recurring_line\`, \`gnubok_delete_employee_recurring_line\`). The employee's own payment for a benefit is a \`net_deduction_benefit_payment\`: it lowers that benefit's taxable value. Set \`benefit_type\` (car, meals, ...) to the benefit it pays for; with two or more benefits it is required.
- **Who is on the run:** \`gnubok_add_salary_run_employee\` and \`gnubok_remove_salary_run_employee\` on a draft run; removing an employee also removes their lines on it.

These tools are search-only: stage them through \`gnubok_stage_tool\` (reads through \`gnubok_call_tool\`) when they are not in your tool list.

Each of these stages a pending operation. Get them approved before calculating, or the calculation will not see them.

After calculating, read \`gnubok_get_run_review({ salary_run_id })\` (search-only read, via \`gnubok_call_tool\` when not listed) before you propose approval: per employee the change since last month and its reasons, and the warnings. Tell the user in two or three sentences what changed and why, and name every warning (a blocking one must be fixed first). Never mark payslips checked: that mark is the person's.

### Step 3: Questions before calculating

Confirm in one short message: the employees on the run (and anyone expected but missing), each owner or variable salary, the absence registered, benefits and extra lines in place, and the payment date. Calculate only when the user says it is complete.

### Step 4: Calculate

\`gnubok_calculate_salary_run({ salary_run_id })\` (draft only; safe to rerun). Accounted computes gross, skatteavdrag from the tax table, net, arbetsgivaravgifter per employee (31.42 % standard; reduced rates for older employees and the temporary youth rate where they apply) and semesterlöneskuld. Never recompute or override these yourself. Pass every entry in \`warnings\` to the user.

After any approved change (salary, absence, payslip line, payment date) calculate again.

### Step 5: Review with the user

\`gnubok_get_salary_run({ salary_run_id })\` (or \`{ period_year, period_month }\`) for totals and per-employee figures; \`gnubok_get_payslip({ salary_run_id, employee_id })\` (search-only read) for one employee's lines and calculation breakdown.

Present per employee: gross, skatteavdrag, net, arbetsgivaravgifter; then run totals. Point out what a consultant would notice: a net much higher than usual without a reason, tax of 0 on a normal salary, a reduced avgift rate, 0 gross that is not a planned nollkörning, a sick deduction that looks too large or too small.

When the user has a fact the calculation cannot know (a jämkning decision for this month that is not on the employee, pay that is no underlag for arbetsgivaravgifter), \`gnubok_set_payslip_adjustment\` (search-only) stages the review step's adjustment of skatteavdrag and arbetsgivaravgifter with the user's reason, on the run in review. The figures come from the user, never from your own estimate.

For an employee with rd_deduction (works with research or development), ask about the month the pay is paid out: was FoU at least half of the actual working time and at least 15 hours, and can they show it? \`gnubok_set_rd_deduction_month\` (search-only) stages the answer; then calculate again. The calculation makes the FoU-avdrag (20 % of the pay, never below the ålderspensionsavgift) and the AGI declares it in ruta 470 and 475. Never answer it yourself, and never make it as a manual adjustment.

### Step 6: Questions before approving

Ask one explicit question: "Stämmer beloppen?" Also confirm the payment date and that the net amounts will actually be paid then. Approve only on a clear yes. Before booking, say "När jag bokför skapas ett verifikat som inte kan ändras, bara rättas." and book only on a clear yes.

### Step 7: Approve, send the payslips, pay, book on payday

**Approve:** \`gnubok_approve_salary_run({ salary_run_id })\` (search-only write: stage it through \`gnubok_stage_tool\` if it is not in your tool list) stages the approval of the calculated run, a draft or a run in review, and stops there: nothing is booked or paid, and \`gnubok_unapprove_salary_run\` takes it back while the run is unpaid and its AGI unfiled. A refusal lists every problem at once: \`SALARY_RUN_APPROVE_VALIDATION_FAILED\` with \`details.issues\` (a calculation missing or out of date, a negative net pay, an employee with a payout and no payable bank account; bank details are never overridden). A payment date that is today or has passed is refused with \`SALARY_RUN_PAYMENT_DATE_PASSED_UNCONFIRMED\`: the pay cannot leave the bank that day, and the date decides the verifikat date and the AGI month. Ask the user: move the date (\`gnubok_revert_salary_run\` for a run in review, \`gnubok_update_salary_run\` with a \`payment_date\` on or after \`details.suggested_payment_date\`, calculate, stage the approval again), or, only when the salaries have already been paid, keep it with \`confirm_payment_date_passed: true\`.

**Send the payslips** once the run is approved, before the pay: \`gnubok_send_payslips({ salary_run_id })\` stages an email link to each employee (\`channel: 'kivra'\` or \`'billo'\` for the PDF in their mailbox). An employee who then points out a missed sick day or travel compensation is fixed before the money leaves: \`gnubok_unapprove_salary_run\` (back to review), \`gnubok_revert_salary_run\` (back to draft), register the change, calculate, approve and send the payslips again (the new links replace the old). The pay never waits for the payslips: when the user wants to pay first, pay.

**Pay** the net pay through the bank, when the user wants the salaries paid from Accounted instead of a payment file and bank payments are on (\`gnubok_get_payments_availability\`): \`gnubok_prepare_salary_payments({ salary_run_id, cash_account_id })\` stages one draft payment per employee with a payout, on the banking day before payday unless \`execution_date\` is given. The run must be approved, paid or booked. For a paid or booked run the person who approves the proposal in Accounted confirms that the pay has not already gone out another way: you never answer that, and an approval by API key is refused. After approval, \`gnubok_approve_payment_orders({ payment_order_ids })\` (search-only, staged) approves the drafts to accounts paid salary before. A payment to an employee account no salary has gone to yet is refused with \`PAYMENT_ORDERS_PAYEE_CONFIRMATION_REQUIRED\`: stage \`gnubok_request_payment_approval({ payment_order_ids })\` (search-only, staged) once per account in the refusal's \`details.accounts\`, since one proposal confirms one account, which only a person approves: hand them each \`bankid_approval.url\` from the answers (they approve with their own BankID without signing in) or they approve them in Accounted. A first salary run to employees whose accounts no salary has gone to yet takes one BankID approval per employee; once a salary to an account has been paid, later salaries to it you approve with \`gnubok_approve_payment_orders\`. A person then signs with BankID on Betalningar (\`gnubok_get_payments_signing_link\`) or through a signing link (\`gnubok_request_payment_signature\`); the run moves to paid when the bank has executed every payment. Without bank payments the payment file is downloaded on the salary run page.

**Book on payday:** \`gnubok_book_salary_run({ salary_run_id })\` stages the booking; every employee must be calculated first. The approval is high risk and needs \`confirmed: true\` on \`gnubok_approve_pending_operation\` (or the user approves in Granskning). On commit the run becomes booked and the lön verifikat is posted: salary cost 7210 (7220 for company owners), withheld tax 2710, avgifter 7510 against 2731, vacation accrual to 2920 and 2940, net pay against the company's bank account (the ledger account of its primary cash account, 1930 unless the company moved it). A run that is not approved yet is approved on the way, so booking alone is the path when the salaries were paid outside Accounted.

That verifikat already credits the bank account and books the tax and avgift liabilities. When the bank payment and the skattekonto draw show up, they are matched against it, never booked a second time (\`bank-reconciliation\`).

### Step 8: AGI

1. **Generate:** \`gnubok_generate_agi({ salary_run_id })\` stages the AGI underlag. The run must be past draft; book first so the AGI matches the books.
2. **File, when Skatteverket is connected:** \`gnubok_agi_submit({ salary_run_id })\` stages the filing. Approval sends the underlag and returns a BankID signing link: **nothing is filed until the user signs** at Skatteverket. Approved by the user in Accounted instead: read it with \`gnubok_list_pending_operations({ status: "committed", operation_type: "submit_agi" })\`, \`result_data.signing_url\`. Afterwards \`gnubok_agi_status({ salary_run_id })\` (search-only read) shows the filing state and kvittensnummer. \`kvittens_read: "not_connected"\` means Skatteverket was not asked: any state but \`signed\` is then no proof that the AGI is unfiled.
3. **Not connected** (\`connected: false\`, or a filing error about the connection): give the user the \`connect_url\` from \`gnubok_connect_skatteverket\` (they authorise with BankID as firmatecknare) and offer the manual path. **Not available** (\`available: false\`, or error \`EXTENSION_DISABLED\`): only the manual path exists. Manual path: download the AGI file from the salary run in Accounted and upload it in Skatteverket's e-tjänst for arbetsgivardeklaration, then sign there.

**Deadline:** the AGI and payment of tax and avgifter are due on the 12th of the month after the payment month; in January and August it is the 17th for companies with turnover up to 40 MSEK; a weekend or holiday moves it to the next business day. The money must be on the skattekonto by then. Late filing costs a förseningsavgift: 625 kr, or 1 250 kr for a declaration Skatteverket has ordered with a föreläggande (SFL 48 kap. 6 §). Always state the concrete date for this run, and warn clearly if it is close or past.

A month with nobody paid: a registered employer still files an AGI with only the huvuduppgift (a nolldeklaration); in Accounted that is a run with no employees on it. Ask whether the company is registered as employer before assuming one is needed.

## A run that is already booked

\`gnubok_book_salary_run\` answers "already booked" and \`gnubok_calculate_salary_run\` refuses anything past draft. A booked salary verifikat is never edited or deleted (BFL 5 kap 5 §).

**A day that became known late** (a missed sick day, VAB, parental leave or hours) after the run was paid or booked, or its AGI filed: do not correct that run. The pay went out in full, so the next pay is reduced (kvittning: the paid month stays as declared and the next month is declared at the lower amount, Skatteverket "Rätta en arbetsgivardeklaration"), and the frånvarouppgift belongs to the period whose pay the absence reduces: the later run's (Skatteverket, Teknisk beskrivning 1.1.18.2, 5.6). Frånvarouppgifter are filed only with a period's first declaration and cannot be added to an earlier one by a correction (9.3). Register the day on its real date with \`carried_to_run_id\` = the next ordinary run that is neither paid nor declared (a draft with the employee on it; create it first if it does not exist), calculate that run and check that the payslip names the dates. A correction draft takes late days only when named and while its period's AGI is not at Skatteverket: only to replace a deduction already typed by hand into the paid run. A pay type that changed since the day's period is refused (\`pay_type_changed\`: settle the difference with a payslip line), and so is an hourly employee's late VAB or parental day (\`hourly_pay\`): it reduces no later pay, so its frånvarouppgift has no later period. Its AGI carries the frånvarouppgift. A deduction already entered by hand on that run for the same days goes: remove that line, or the days are deducted twice.

A missed day while the run is calculated or approved, not yet paid and its AGI not filed: revert the run to draft (\`gnubok_unapprove_salary_run\` for an approved run, then \`gnubok_revert_salary_run\`) and register the day there. A correction run takes no new day in its window for an employee the corrected run paid: that run was booked, so the pay went out and the day is a late day for the next ordinary run. An employee added to the correction has their days read by it as usual.

If the user finds another error in a booked run (wrong salary, forgotten benefit):

- The fix is a **rättelsekörning**: \`gnubok_correct_salary_run({ salary_run_id })\` (search-only, stage it through \`gnubok_stage_tool\`; high risk, the approval needs \`confirmed: true\`). It reverses the original verifikat with storno entries, marks the run corrected, and creates a new draft run for the same period with the same employees and lines. Walk the user through the preview before approval.
- Then continue from Step 2 on the new draft run: change, calculate, review, book.
- The AGI must be corrected too: a corrected AGI replaces the whole declaration for that period. Generate and file it for the new run; if the original was already filed, tell the user the corrected one must be filed as well.
- If the period is locked or the year closed, stop (see Stop conditions).

## When a tool call fails

- **Validation** ("must be YYYY-MM-DD", "Invalid employee: ...", jämkning dates missing): fix the argument from facts you have, or ask. Never fill a field with a plausible guess.
- **\`VALIDATION_ERROR\` from calculation:** an employee lacks required data (tax table for A-skatt, hourly rate, negative salary, a work schedule that does not fit the company's calculation rules). Check each employee with \`gnubok_get_employee\`, name the gap to the user, stage the fix, calculate again.
- **\`SALARY_RUN_TAX_TABLE_MISSING\`:** tax tables could not be fetched. Retry once after a short wait; if it fails again, stop and tell the user.
- **\`SALARY_RUN_TAX_TABLE_NOT_PUBLISHED\`:** Skatteverket has not published the payment year's tax tables yet (they usually come in December). Do not retry and do not move the payment date: tell the user, and calculate again once the tables are out.
- **\`SALARY_RUN_NOT_CALCULATED\`:** an input changed after the last calculation (a line, a day, a förmån, the employee card), so approval and booking refuse the old figures. Draft: calculate again. In review: \`gnubok_revert_salary_run\`, approve that, then calculate.
- **\`SALARY_RUN_CALCULATE_FAILED\`:** the run is not a draft. Read its status with \`gnubok_get_salary_run\`. In review: \`gnubok_revert_salary_run\`, approve that, then calculate. Booked: see "A run that is already booked".
- **Not found** (run or employee): wrong id or wrong company. Recheck \`company_id\` first.
- **Conflict** ("already exists for this period", overlapping avvikelseperiod, "already booked"): the state is not what you assumed. Read it, explain it, ask. Never create a duplicate.
- **Period locked or closed** (\`period_status\` in a preview, or the commit is refused): do not work around it, and do not move the payment date to dodge the lock. Tell the user; unlocking is their decision (\`month-end-close\`).
- **Capability gate** (the EF owner error, \`EXTENSION_DISABLED\`): the company's legal form or the environment does not allow it. Explain and offer the right path (eget uttag, manual AGI).
- **Staged for approval** (\`staged: true\`): not an error; nothing has happened yet. Never retry a write because it "did nothing": check \`gnubok_list_pending_operations\` first.

## Approval discipline

- Every write in this skill stages a pending operation. The user approves in chat (you call \`gnubok_approve_pending_operation\` on a clear yes, with \`confirmed: true\` for high-risk operations) or in Granskning in Accounted. A widget-capable client can show them with \`gnubok_list_pending_operations({ render_ui: true })\` (optional); without widgets, list them in chat: what, who, amount.
- Never invent amounts, dates, tax tables or personnummer. Every number comes from the user, the employee record or Accounted's calculation.
- If you add or compare amounts yourself, round to whole öre (two decimals), never with toFixed. Account numbers are strings ("7210").
- Never delete anything, never edit a booked run or a posted verifikat, never bypass approval.
- Changed bank details on an employee are a fraud risk: when \`gnubok_update_employee\` touches \`clearing_number\` or \`bank_account_number\`, say so explicitly and ask the user to confirm it with the employee directly.

## Stop conditions: this needs a human

Stop and hand over when:

- The user asks how much salary an owner should take, or about 3:12, dividend versus salary, or löneväxling.
- An EF owner wants to be on payroll.
- A correction touches a locked period or a closed fiscal year.
- A foreign employee, work abroad, SINK, or someone with F-skatt the user wants to run as salary.
- A car benefit or other förmån whose value the user does not know.
- The deadline has passed, or Skatteverket has sent a letter about the AGI.

Phrase it as: "Det här behöver en människa (din redovisningskonsult eller Skatteverket): här är vad jag hittade ...", followed by the facts and exactly what they need to decide.

## Vacation year

Once a year, after the vacation year ends: \`gnubok_close_vacation_year\` stages the semesterårsavslut (rolls balances forward, sends expired saved days to forced payout, may book a 2920/2940 adjustment). High risk: walk the user through the preview before approval. Forced payouts are paid as semesterersättning in the next salary run.

## Report at the end

In the user's language, short groups:

- **Done:** run, period, payment date, totals (gross, tax, avgifter, net).
- **Staged for approval:** each pending operation.
- **Needs your answer:** each open question, with the facts.
- **Could not do (and why):** e.g. Skatteverket not connected, a value only the user can give.
- **Next step:** the AGI deadline (the date), paying net salaries and the skattekonto before it, matching the payments in \`bank-reconciliation\`.

## Tools

- \`gnubok_list_companies\`, \`gnubok_get_agent_briefing\`, \`gnubok_list_fiscal_periods\`, \`gnubok_connect_skatteverket\` (orientation, read)
- \`gnubok_list_employees\`, \`gnubok_get_employee\`, \`gnubok_get_salary_journal\` (read; the last two via \`gnubok_call_tool\` when not listed)
- \`gnubok_create_employee\`, \`gnubok_update_employee\`, \`gnubok_set_employee_opening_balances\` (staged writes)
- \`gnubok_list_salary_runs\` (read, via \`gnubok_call_tool\` when not listed)
- \`gnubok_create_salary_run\`, \`gnubok_update_salary_run\` (via \`gnubok_stage_tool\` when not listed), \`gnubok_set_run_salary\` (staged writes, draft runs)
- \`gnubok_add_payslip_line\`, \`gnubok_update_payslip_line\`, \`gnubok_delete_payslip_line\`, \`gnubok_add_salary_run_employee\`, \`gnubok_remove_salary_run_employee\` (staged writes, draft runs, via \`gnubok_stage_tool\` when not listed)
- \`gnubok_set_worked_days\`, \`gnubok_delete_worked_days\`, \`gnubok_add_employee_benefit\`, \`gnubok_update_employee_benefit\`, \`gnubok_delete_employee_benefit\`, \`gnubok_add_employee_recurring_line\`, \`gnubok_update_employee_recurring_line\`, \`gnubok_delete_employee_recurring_line\` (staged, via \`gnubok_stage_tool\`); \`gnubok_list_worked_days\`, \`gnubok_list_employee_benefits\`, \`gnubok_list_employee_recurring_lines\` (read, via \`gnubok_call_tool\`)
- \`gnubok_set_pay_inputs\`, \`gnubok_delete_pay_inputs\` (staged, via \`gnubok_stage_tool\`); \`gnubok_list_pay_inputs\` (read, via \`gnubok_call_tool\`)
- \`gnubok_register_absence\`, \`gnubok_delete_absence\` (staged), \`gnubok_list_absence\`, \`gnubok_get_vacation_balance\` (read)
- \`gnubok_decide_absence_request\`, \`gnubok_decide_worked_hours_report\` (staged, via \`gnubok_stage_tool\`); \`gnubok_list_absence_requests\`, \`gnubok_list_worked_hours_reports\` (read, via \`gnubok_call_tool\`)
- \`gnubok_calculate_salary_run\` (draft only, rerunnable), \`gnubok_get_salary_run\`, \`gnubok_get_payslip\` (read)
- \`gnubok_approve_salary_run\` (staged, via \`gnubok_stage_tool\` when not listed: approves a calculated run and stops there)
- \`gnubok_book_salary_run\` (staged, high risk; approves and marks the run paid on the way), \`gnubok_mark_salary_run_paid\` (staged, when the pay-out is recorded before booking)
- \`gnubok_correct_salary_run\` (staged, high risk: rättelsekörning of a booked run)
- \`gnubok_list_salary_payment_files\` (read: which bank payment files were generated; the file itself is downloaded on the salary run page)
- \`gnubok_list_premium_rules\` (read); \`gnubok_create_premium_rule\`, \`gnubok_update_premium_rule\`, \`gnubok_delete_premium_rule\` (staged: the company's OB and övertid rules, which price worked hours with shift times in every run not yet approved)
- \`gnubok_delete_salary_run\` (staged: a draft run only, for a run created for the wrong month; its typed lines go with it, the registers stay)
- \`gnubok_reconcile_vacation_liability\` (staged: books the semesterlöneskuld at its computed value on a date, one verifikat against 2920 and 2940, for a month or quarter end without a salary run)
- \`gnubok_prepare_salary_payments\` (staged, via \`gnubok_stage_tool\` when not listed: the net pay as draft bank payments for BankID signing on Betalningar), then \`gnubok_approve_payment_orders\` (staged) to approve the drafts, and \`gnubok_request_payment_approval\` (staged, one proposal per account, a person approves it with BankID) for an employee's first salary to an account
- \`gnubok_generate_agi\`, \`gnubok_agi_submit\` (staged; filing needs BankID), \`gnubok_agi_status\` (read)
- \`gnubok_get_fora_report\` (read, via \`gnubok_call_tool\`: what the monthly Fora file says for a payment month, for arbetare with a Fora code \`fora_fok_id\` on the employee; the file itself is downloaded on the salary run page and uploaded on Fora's Mina sidor by the last day of the following month)
- \`gnubok_close_vacation_year\` (staged, high risk, yearly)
- \`gnubok_list_pending_operations\`, \`gnubok_approve_pending_operation\` (approval)
`

export const payrollMonthlySkill: Skill = {
  slug: 'payroll-monthly',
  name: 'Lön och AGI',
  summary: 'Monthly salary run and AGI: check employees and legal form, register absence and changes, calculate, review, approve, pay, book on payday, then generate or file the AGI before the deadline.',
  tags: ['monthly', 'payroll', 'lön', 'agi', 'arbetsgivardeklaration', 'compliance'],
  body,
  tier: 'workflow',
  // Only relevant when the company actually has employees. EF without payroll
  // (most sole traders) shouldn't see this in the discovery list.
  applicability: { entity_type: 'both', requires: ['employees'] },
}
