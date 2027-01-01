---
name: month-close
description: Close a month in Accounted. Use when the user says "stang manaden", "manadsavslut", "month-end close", "close the period", or wants the monthly closing routine done.
argument-hint: "[month]"
---

# Month close

Run the monthly close as a checklist against live data. The authoritative checklist lives server-side and is tailored to this company; this skill orchestrates it, it does not replace it.

## Flow

1. If not already done this session, call `accounted_get_agent_briefing` and read `Accounted://period/active` (for a company other than the default: `Accounted://company/{company_id}/period/active`) to confirm which period is being closed.
2. Load the checklist: `accounted_load_skill("month-end-close")`. Follow it step by step with the company's real numbers.
3. Bank first: if unreconciled transactions exist in the period, load `accounted_load_skill("bank-reconciliation")` and clear them before anything else. Unbooked items route through the `/accounted:bookkeep` flow.
4. Work the remaining checklist items (accruals, recurring vouchers, control balances). Every correction is staged and individually approved by the user; use storno-style corrections through the product's tools, never edit posted entries.
5. If the month ends a VAT period, hand over to `/accounted:vat` rather than improvising the momsdeklaration inside this flow.
6. Lock the month only as the final step and only after the user explicitly confirms. Closing a month means setting the lock date ("Bokföring låst t.o.m.") to its last day, the way the checklist says. Never use `accounted_lock_period` or `accounted_close_period` for a month: they lock and close the whole fiscal year.
7. Report in the user's language: closed, or blocked with a concrete list of what stands in the way.

## Rules

- The server-side checklist is authoritative; do not substitute a generic month-end list from memory.
- Every write stages a pending operation; the user approves each before it is booked.
- Never work around a locked or closed period; surface it and stop.
- Flow names: `/accounted:<name>` is how Claude Code spells this plugin's flows. In another client, use the skill or command named `<name>`, and give the user the name that client shows.
- Company context: if the working directory (or a parent, nearest wins) contains `.accounted.json` with `{ "company_id": "<uuid>", "name": "<name>" }`, pass that `company_id` on every company-scoped call and say the company name once at the start. Otherwise, if `accounted_list_companies` is among your tools, the account reaches several companies: call it and ask once which company the task concerns (or whether it spans all of them) before any write, never write to a company the user did not name, and read back the `company: { company_id, name, org_number, is_default }` block that opens every result whenever it is not the company they named. If `accounted_list_companies` is not among your tools, this connection works on one company, and only the answers to proposals and writes carry the block. If you hold several Accounted connections, pass the `company_id` of the company the user named on every write in its books: a connection that works on another company refuses it.
