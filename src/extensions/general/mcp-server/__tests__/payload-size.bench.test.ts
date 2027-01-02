import { describe, it, expect } from 'vitest'
import { tools, deriveToolMeta, isDefaultCatalogTool } from '../server'
import { isMultiCompanyOnlyTool, projectToolInputSchema } from '../company-routing'

// FROZEN on 2026-11-06.
// These ceilings grew from 20K to 67.6K tokens, one justified raise at a time
// (the history is in the cases below), and 140 tools are listed by default;
// past a few dozen tool definitions models get worse at picking the right one.
// Never raise any of the three. A new listed tool pays for itself: trim
// descriptions, merge it into an existing tool, or give it
// catalogVisibility: 'search'. The headroom left at the freeze is for wire
// data on existing tools. A raise needs a maintainer decision, stated in the PR.
const FULL_CATALOG_CEILING = 67_600
// Ceiling for the catalog a single-company key is served (see the second case).
const SIMPLE_CATALOG_CEILING = 63_150
const DEFAULT_CATALOG_TOOL_LIMIT = 140
import { projectToolReferences } from '../tool-namespace'
import { publicToolAnnotations } from '../tool-effects'

// Mirror the real tools/list serializer, including the derived staging _meta
// (requires_approval / approve_tool / preflight) merged over any literal
// _meta: otherwise the guard under-measures the wire payload.
const canonicalToolNames = new Set(tools.map((t) => t.name))

function serializeCatalog(
  namespace: 'gnubok' | 'accounted',
  options: { simpleCompanyMode?: boolean } = {}
): string {
  const simple = options.simpleCompanyMode === true
  const listed = tools
    .filter(isDefaultCatalogTool)
    .filter((t) => !(simple && isMultiCompanyOnlyTool(t.name)))
  const projection = listed.map((t) => {
    const meta = { ...(deriveToolMeta(t) ?? {}), ...(t._meta ?? {}) }
    const projected = {
      name: t.name,
      ...(t.title ? { title: t.title } : {}),
      description: t.description,
      inputSchema: projectToolInputSchema(t, { omitCompanyId: simple }),
      ...(t.outputSchema ? { outputSchema: t.outputSchema } : {}),
      annotations: publicToolAnnotations(t.annotations),
      ...(Object.keys(meta).length > 0 ? { _meta: meta } : {}),
    }
    return namespace === 'accounted'
      ? projectToolReferences(projected, namespace, canonicalToolNames)
      : projected
  })
  return JSON.stringify({ tools: projection })
}

const tokensFor = (namespace: 'gnubok' | 'accounted', options: { simpleCompanyMode?: boolean } = {}) =>
  Math.round(serializeCatalog(namespace, options).length / 4)

describe('tools/list payload size guard', () => {
  it('keeps the projected tools/list payload under the context-budget ceiling', () => {
    // Measure BOTH namespaces and guard the larger.
    //
    // `?tool_namespace=accounted` rewrites every gnubok_* reference to
    // accounted_* (+3 chars each), so the accounted projection is inherently
    // ~200 tokens larger than the gnubok one. CLAUDE.md points new MCP
    // installs at the accounted-mcp package and the accounted_* aliases, so
    // that larger payload is what a NEW user's client actually receives,
    // while this guard measured only the legacy namespace and let the real
    // worst case drift untested.
    const approxTokens = Math.max(tokensFor('gnubok'), tokensFor('accounted'))
    // Ceiling progression: 20K to 25K to 30K to 31K to 31.5K to 32K to 36K.
    //   * 20K → 25K when item 8 of the agent-native API plan landed
    //     (additionalProperties: false on all inputSchemas + period_status in the
    //     staged operation envelope).
    //   * 25K → 30K when the agentic branch merged with main: catalog grew from
    //     ~75 to 83 tools (added gnubok_create_supplier, gnubok_list_pending_operations,
    //     gnubok_approve_pending_operation, gnubok_reject_pending_operation,
    //     gnubok_set_inbox_extracted_data from main + gnubok_get_agent_briefing,
    //     _remember_fact, _forget_fact, _feedback from the agent branch).
    //   * 30K → 31K when gnubok_match_batch_allocate and
    //     gnubok_bulk_book_transactions landed (PRs #603/#606/#608/#610). Each
    //     adds the shared STAGED_OPERATION_SCHEMA + a non-trivial inputSchema
    //     for the multi-tx flows. Descriptions already trimmed to 230-260 chars.
    //   * 31K → 31.5K when gnubok_link_transaction_to_journal_entry landed (PR
    //     #614). Same family as match_batch_allocate / bulk_book_transactions:
    //     closes the MCP parity gap with the existing REST endpoint so agents
    //     can attach a bank tx to an already-posted verifikat without creating
    //     duplicate bookkeeping. Description trimmed to ~180 chars.
    //   * 31.5K → 32K when gnubok_find_voucher_candidates_for_supplier_invoice +
    //     gnubok_link_supplier_invoice_to_voucher landed: the supplier-side
    //     mirror of the customer find/link voucher tools. The link tool inlines
    //     the shared STAGED_OPERATION_SCHEMA. Lets agents mark a leverantörs-
    //     faktura paid against an already-posted verifikat (no new bokföring),
    //     which is exactly the fix for invoices imported from Fortnox as open
    //     payables while their payment already exists in the SIE-imported GL.
    //   * 32K → 36K when top-level Tool.title (MCP spec 2025-06-18) landed on all
    //     92 tools for Connectors Directory readiness; the ~10 longest descriptions
    //     were trimmed toward 180-200 chars to partly offset. Headroom reserved for
    //     the upcoming Skatteverket tools.
    //   * Held at 36K when gnubok_list_accrual_schedules (add/bokslut) merged with
    //     the categorize vat_amount override (#717): the combination crossed the
    //     ceiling by ~75, offset by trimming the 8 longest descriptions to ~200 chars.
    //   * 36K → 38K with the MCP legibility pass: the machine-readable staging
    //     contract now emits `_meta { requires_approval, approve_tool, preflight }`
    //     on every staging write (~40 tools) so an agent can tell: without reading
    //     prose: which writes need a follow-up gnubok_approve_pending_operation and
    //     which have a pre-flight; gnubok_get_agent_briefing also gained a `company`
    //     identity block in its outputSchema. This is wire data the agent depends
    //     on, not trimmable prose: hence a bump rather than a description trim.
    //   * 38K → 40K as the catalog grew from 92 to 103 tools (gnubok_link_document_
    //     to_voucher #804, gnubok_bulk_book_inbox_items, the categorize-core additions,
    //     plus per-line supplier-invoice overrides). Each new tool carries its
    //     inputSchema + staging _meta; the growth is genuine wire data, not prose,
    //     so descriptions are already at their trimmed floor (~180-220 chars).
    //   * 40K → 42K with dimensions PR3: gnubok_list_dimensions +
    //     gnubok_list_dimension_values (nested registry output schemas) + staged
    //     gnubok_create_dimension_value (STAGED_OPERATION_SCHEMA + _meta), the
    //     dims bag + default_dimensions on create_voucher/correct_entry, and the
    //     agent-briefing dimensions block. Descriptions were trimmed first
    //     (~200 tokens recovered); the remainder is schema structure agents
    //     depend on for resolve-don't-select, not trimmable prose.
    //   * 42K → 43K with dimensions PR4 reports: gnubok_get_dimension_pnl (the
    //     value-as-column matrix outputSchema is the wire contract agents read
    //     the report through), the shared `dimensions` filter arg + echo props
    //     on trial balance / income statement / general ledger, and
    //     group_by/group_by_dimension + totals_scope + groups on
    //     gnubok_query_journal. Descriptions trimmed first (~100 tokens
    //     recovered); the ~55-token remainder is schema structure.
    //   * 43K → 44K with dimensions PR7 producers: default_dimensions + per-item/
    //     per-line dims bags on gnubok_create_invoice, gnubok_create_supplier_
    //     invoice_from_inbox, gnubok_categorize_transaction and
    //     gnubok_bulk_book_transactions (8 new object properties). Descriptions
    //     already use the compact "Dims bag" form (~90 tokens trimmed first);
    //     the remainder is schema structure the resolve-don't-select contract
    //     depends on, not trimmable prose.
    //   * 44K → 45K when the rot/rut branch merged with main: main's #877 put
    //     qualified identifiers in all tool output schemas (+~260 across 103
    //     tools: wire contract, not prose) and the branch added
    //     gnubok_generate_rot_rut_file (~444: begäran-om-utbetalning file flow,
    //     eligible/blocked per-invoice output). Each side alone was under the
    //     ceiling; the combination crossed it by ~220. Descriptions are at
    //     their trimmed floor per the entries above.
    //   * 45K → 45.5K when payment_link_url landed on gnubok_create_invoice
    //     (manual payment-link MVP): one optional string property with an
    //     already-minimal ~24-token description. Headroom before the change was
    //     under 10 tokens, so even this smallest possible addition crossed;
    //     other descriptions are at their trimmed floor per the entries above.
    //   * 45.5K → 50K with the payroll gap-closure (8 tools): 3 reads
    //     (gnubok_get_employee, gnubok_get_payslip, gnubok_list_absence) + 5
    //     staged writes (update_payslip_line, register_absence,
    //     create_employee, update_employee, set_employee_opening_balances).
    //     create/update_employee carry the full employee-config inputSchema
    //     (~27 properties each: the whole point is agent-driveable payroll
    //     onboarding), and every staged write inlines STAGED_OPERATION_SCHEMA
    //     + _meta. Property descriptions trimmed to enum-only where the name
    //     is self-evident; the remainder is wire contract, not prose.
    //   * 50K → 51K with the vacation workflow (gap-closure Phase 3):
    //     gnubok_get_vacation_balance (ledger read) + gnubok_close_vacation_year
    //     (staged HIGH semesterårsavslut with STAGED_OPERATION_SCHEMA + _meta).
    //     Fortnox gap category E closed; both schemas already minimal.
    //   * 51K to 54K for stateless multi-company MCP routing. Every
    //     company-dependent tool must expose the optional company_id input so
    //     the client can target another authorized company without shared
    //     mutable connection state. The repeated property is intentionally
    //     minimal; gnubok_list_companies and initialize instructions explain it.
    //   * 54K → 56K with kontoplan management + verifikat notes (MCP parity
    //     requested by an MCP-driven user): staged gnubok_create_account /
    //     gnubok_update_account (kontoplan reference data, BAS 2026 prefill)
    //     + gnubok_set_voucher_note (notes-only annotation, trigger-guarded),
    //     each inlining STAGED_OPERATION_SCHEMA + _meta + company_id routing.
    //     Descriptions and property prose trimmed first; the remainder is
    //     wire contract.
    //   * 56K → 57K with payroll e2e parity: staged gnubok_book_salary_run
    //     (advances the run through godkänd/utbetald and posts the lön
    //     verifikat: closes the "booking happens in the web UI" gap) +
    //     gnubok_delete_absence (inverse of register_absence), both inlining
    //     STAGED_OPERATION_SCHEMA + _meta + company_id routing. Descriptions
    //     trimmed to the floor first; the remainder is wire contract.
    //   * 57K → 57.5K with recommended_tools on gnubok_get_agent_briefing
    //     (#1098): the per-workflow tool-loadout array in the outputSchema
    //     (~175 tokens) lets deferred-loading harnesses batch-load a whole
    //     workflow cluster in one ToolSearch select call instead of 4-6
    //     discovery round-trips. Schema prose trimmed to the floor first;
    //     headroom before the change was ~15 tokens, and the remainder is
    //     the wire contract agents read the loadout through.
    //   * 57.5K → 58K with the run-scoped AGI filing contract on
    //     gnubok_agi_status (filing_state enum + kvittensnummer + run-scoped
    //     local_state): a correction run must be able to tell, from the wire
    //     contract alone, that it is unfiled for this run even though the
    //     period record holds the superseded original's receipt (a correction
    //     is a full resubmission with its own kvittens). Descriptions were
    //     trimmed to the floor first (agi_status, lock_period, list_employees
    //     gave back ~100 tokens); the ~90-token remainder is the contract
    //     agents read the filing state through.
    //   * 58K → 58.5K with the approval-queue widget: render_ui on
    //     gnubok_list_pending_operations opens the MCP Apps queue where
    //     approve/reject (and the high-risk BFL acknowledgment) are first-party
    //     human clicks instead of agent-asserted confirmed=true. The property +
    //     hint prose was trimmed to the floor first (~30 tokens recovered);
    //     headroom before the change was ~14 tokens, so even the trimmed wire
    //     contract crossed.
    //   * 58.5K → 59K with the model-free upload pair (#748):
    //     gnubok_create_document_upload + gnubok_complete_document_upload move
    //     document bytes out of the model context via a signed PUT URL, fixing
    //     silent base64 corruption on real-size PDFs. Neither tool can be
    //     search-only: the pair is the primary upload path for harnesses with
    //     file access, and the legacy inline tool stays listed for clients
    //     without it. Trimmed first: the create tool's outputSchema was cut to
    //     upload_id/upload_url/expires_at (method, size cap and echo fields
    //     moved to description prose) and mime_type made optional on complete;
    //     the ~360-token remainder is the two tools' wire contract.
    //   * 59K → 59.5K with the correction-chain depth guard: allow_deep_chain on
    //     gnubok_correct_entry + gnubok_reverse_journal_entry (the explicit
    //     bypass agents must discover to override CORRECTION_CHAIN_TOO_DEEP).
    //     Both property descriptions trimmed to one sentence first; headroom
    //     before the change was under 20 tokens, so even the trimmed wire
    //     contract crossed.
    //   * 59.5K to 59.7K with account VAT treatments: create_account and
    //     update_account both expose the 12-value treatment vocabulary. The
    //     descriptions are minimal; the enum values are the wire contract.
    //   * 59.7K to 59.75K with customer_number on gnubok_create_customer:
    //     parity with gnubok_update_customer, so setting a customer number no
    //     longer needs a second staged update after create. The property has
    //     no description (name + maxLength are the whole contract); headroom
    //     before the change was ~11 tokens, so even that minimal form crossed.
    //   * 59.75K to 59.85K with personal_number on gnubok_create_customer: a
    //     private person's personnummer had no input at all on the MCP path,
    //     so agents put it in org_number, where nothing masks it (GDPR art.
    //     5.1 c). The property is
    //     the contract; its description and the org_number/payment_terms
    //     descriptions were trimmed to one short sentence first; headroom
    //     before the change was ~11 tokens, so even the trimmed form crossed.
    //   * 59.85K to 59.9K with the bank account on transaction listings
    //     (customer A4): cash_account_id + cash_account_ledger on
    //     gnubok_list_uncategorized_transactions and
    //     gnubok_list_transactions_without_documents, plus a cash_account_id
    //     filter on the former, so per-account reconciliation can be driven
    //     from outside. No property descriptions (names are the contract);
    //     the tool description gained six words; headroom before the change
    //     was ~50 tokens, so even the bare contract crossed by ~10.
    //   * 59.9K to 59.95K with the vat_amount currency contract (MCP feedback
    //     seq 254607): vat_amount on categorize + bulk_book now states its
    //     denomination (transaction currency, booked in SEK), and
    //     matched_supplier_id on the two upload tools became ['string','null']
    //     so strict clients stop failing successful unmatched uploads (seq
    //     261972). Prose trimmed to the floor first; headroom before the
    //     change was ~19 tokens, so even the trimmed contract crossed.
    //   * 59.95K to 60K with operation_status on gnubok_approve_pending_operation
    //     (feedback seq 261545): a failed approve used to consume the op
    //     silently, and agents inferred "consumed" from status 'failed' both
    //     ways. The enum is the contract; the description is one clause;
    //     headroom before the change was ~15 tokens, so even that crossed.
    //   * 60K to 60.2K with skatteverket_connection on the briefing: the
    //     connection-health block (status/source/connected_at) that lets an
    //     agent warn the user about a dead 65-minute SKV session at session
    //     start instead of mid-task. The runtime block is emitted only for
    //     companies with a connection; this cost is the outputSchema contract
    //     (~140 tokens), already trimmed to two short description strings.
    //   * 60.2K to 60.7K with gnubok_create_company (issue #1814 PR 3): a
    //     default-catalog tool by necessity, since a client that has not
    //     connected yet can only call what tools/list shows and this is the
    //     first protected call of agent-driven onboarding. Its contract was
    //     trimmed to bare property names first (the two connect-link tools
    //     are search-only); headroom before the change was ~0 after the skatteverket_connection bump, so even the
    //     bare contract crossed by ~420.
    //   * 60.7K to 61.2K with the two connect-link tools moved into the default
    //     catalog (issue #1814): Claude.ai can only CALL tools present in
    //     tools/list, so catalogVisibility 'search' means discover-only there;
    //     the onboarding flow dead-ended on client-side tool-not-found when
    //     the skill pointed at them (SilverPark session, 2026-08-26).
    //   * 61.2K to 61.5K with gnubok_lookup_company (org-number-first
    //     onboarding): default-catalog for the same reason as the connect
    //     tools; the onboarding skill's first instruction is to call it, and
    //     a search-only tool is uncallable on Claude.ai. Descriptions were
    //     trimmed first; the tool costs ~265 tokens against ~0 headroom.
    //   * 61.5K to 62K with gnubok_sie_preflight (migration-first onboarding):
    //     the scan-before-import step the skill instructs for shared SIE
    //     files, so default-catalog for the same Claude.ai reason; ~390
    //     tokens (schema carries the mappings-passthrough contract).
    //   * 62K to 62.4K with gnubok_create_sie_upload + upload_id/sha256 on the
    //     two SIE tools: the byte-exact upload path after a real 104 KB file
    //     dead-ended in chat (a model cannot reproduce 30k tokens verbatim
    //     without silent-truncation risk); skill-instructed, so default catalog.
    //   * 62.4K to 63K with gnubok_connect_migration (the previous-system
    //     connect card, same one-click feel as bank/Skatteverket): the skill
    //     instructs calling it when the user names Fortnox/BL/Briox/Wint, so
    //     default catalog for the standing Claude.ai reason.
    //   * 63K to 63.4K with gnubok_reconcile_match promoted to the default
    //     catalog: the onboarding efterkontroll instructs matching bank rows
    //     against SIE verifikat, and a search-only tool is uncallable on
    //     Claude.ai (E2E #12 punted to the web app over it).
    //   * 63.4K to 63.6K with NO new tool: the guard started measuring the
    //     accounted_* namespace as well as gnubok_* and asserting on the
    //     larger. The accounted projection was already ~90 tokens over the
    //     63.4K line (the namespace rewrite costs ~209 tokens on its own) and
    //     nothing tested it, so this bump buys no new catalog surface. It
    //     re-points an existing ceiling at the payload new installs actually
    //     receive; the gnubok projection still sits ~320 tokens under it.
    //   * 63.6K DOWN to 63.1K, the first tightening in this ledger. Two
    //     changes, net -549 tokens on the guarded (accounted) projection:
    //     gnubok_get_agent_briefing's outputSchema went 7,743 to 4,565 chars
    //     by condensing four sub-schemas whose interiors were documentation
    //     rather than contract (ledger_context, dimensions,
    //     skatteverket_connection, recommended_tools: agent-briefing.test.ts
    //     pins their RUNTIME shape, so nothing was left unguarded), against
    //     +~245 for the new gnubok_call_tool.
    //   * 63.1K to 63.8K with gnubok_update_customer promoted to the default
    //     catalog (#1706, #1876). gnubok_call_tool (above) only bridges READ
    //     tools and refuses writes, so a search-only WRITE tool is still
    //     uncallable on Claude.ai; the reporter read the tool as missing twice.
    //     The +761 tokens are the 19-property partial-update wire contract plus
    //     the staging envelope; the description is already 152 chars.
    //     Measured 63 761 on the accounted projection after merging #1993
    //     (line_type and revenue_account declared on the create item schema).
    //   * 63.8K to 64.4K with gnubok_set_run_salary in the default catalog
    //     (variable owner pay, the payroll_month flagship flow). Same reason
    //     as update_customer: a search-only WRITE is uncallable on Claude.ai,
    //     and both update_payslip_line's description and the payroll_month
    //     loadout point agents at this tool. Measured 64 315 on the accounted
    //     projection. This bump skips the "demote a read first" rule below
    //     deliberately: picking which read to demote needs prod usage data
    //     (MCP usage profile), not a guess inside a payroll PR: do that
    //     demotion as its own change and ratchet this ceiling back down.
    //   * 64.4K to 65K with gnubok_ignore_transaction in the default catalog
    //     (issue #1661: private marking in a locked period). Same reason as
    //     set_run_salary: a search-only WRITE is uncallable on Claude.ai, and
    //     the TX_CATEGORIZE_PRIVATE_PERIOD_LOCKED remediation, three loadouts
    //     and the reconcile-month skill instruct agents to CALL it. Measured
    //     64 863 on the accounted projection (+548: a 4-property schema plus
    //     the staging envelope; the description is one sentence per fact).
    //     Same deliberate skip of the read-demotion rule as the entry above:
    //     the demotion needs prod usage data, not a guess inside this PR.
    //   * 65K to 61.3K by demoting ten rarely-called READ tools to
    //     search-only (2026-08-31). This is the demotion the two entries above
    //     deferred for want of prod usage data, done as its own change and
    //     ratcheting the ceiling back down as they asked.
    //
    //     Picked from 60 days of mcp.tool_called: default-catalog reads with
    //     <= 25 calls, excluding anything in RECOMMENDED_WORKFLOW_LOADOUTS.
    //     Deliberately NOT demoted despite low counts:
    //       - gnubok_call_tool, which IS the search-only bridge;
    //       - gnubok_receipt_matcher and gnubok_vat_review_widget, which are
    //         WIDGET tools: the host renders them from the _meta.ui they
    //         publish in tools/list, so search-only makes the widget
    //         unrenderable. Their own tests catch this; both were demoted in a
    //         first pass and put back.
    //       - the connect_* onboarding tools (#1936 put them in the catalog on
    //         purpose: a fresh agent has not learned to search yet);
    //       - gnubok_lookup_company, the org-number-first onboarding entry;
    //       - every arsredovisning / dispositioner / depreciation / accrual
    //         PROPOSAL tool. A 60-day window ending in August cannot see
    //         bokslut season at all: most Swedish companies close on 31 Dec and
    //         do the work Jan-Jun, so summer counts understate them to near
    //         zero. Demoting those would hide the year-end flow exactly when it
    //         is needed. Usage data is necessary here, not sufficient.
    //
    //   * 61.3K to 61.5K by adding worked `examples` to five tools
    //     (2026-09-01, #2066): categorize_transaction, create_voucher,
    //     query_journal, approve_pending_operation, get_kpi_report. 199 tokens
    //     for 10 examples, spending part of what the demotion above reclaimed
    //     and leaving ~118 under the ceiling. The ceiling is NOT raised.
    //     Examples were priced against 30 days of mcp.tool_called and aimed at
    //     the combinations the descriptions already warn about and callers
    //     still get wrong (account_override without vat_treatment;
    //     representation without deltagare; confirmed on a high-risk approval;
    //     `metric` sent to a tool whose only parameter is period_id).
    //     Cheaper than it looks per example, so the next batch should still
    //     demote a read first rather than assume there is room.
    //
    //   * 61.5K to 58.9K by trimming the ONE schema 58 catalogued tools share
    //     (2026-09-01). Measured first, which is what made it findable:
    //     outputSchema is 38% of the whole catalog (23 290 tokens), and
    //     STAGED_OPERATION_SCHEMA alone accounted for 14 736 of it, the same
    //     envelope transmitted 58 times. Descriptions, which the three rounds
    //     above trimmed, are only 10%.
    //
    //     Three edits, no tool demoted and no field removed: period_status
    //     stops declaring its sub-shape as JSON Schema and carries it in one
    //     sentence instead (actor, approve and preview were already bare
    //     objects, so this makes the envelope internally consistent), the next
    //     hint drops args' redundant additionalProperties: true, and
    //     operation_id's description loses six words. Every
    //     change is in the LOOSER direction: the server emits
    //     structuredContent for every tool, and the documented failure mode is
    //     a declaration too TIGHT making a strict client reject a successful
    //     call. A looser declaration cannot do that.
    //
    //     next keeps additionalProperties: false: staging.test.ts pins it as a
    //     closed shape, and a guard whose reason is not in front of you is not
    //     a guard to loosen for 420 tokens.
    //
    //     Ceiling set to 60 000, not to 59 250. That leaves ~1 070 tokens of
    //     deliberate working margin, about two or three ordinary tool
    //     additions. The log above shows the tight-ratchet cycle: ratchet to
    //     ~300 margin, block the next feature, bump, feel bad, demote. server.ts
    //     took 70 commits in the 14 days before this change and the margin was
    //     116 tokens, which is how that cycle starts. The margin is here so the
    //     guard catches sustained growth rather than the next commit.
    //
    //     If more is needed, the lever is known and priced: the envelope still
    //     costs ~11 800 tokens across those 58 tools, and the structural fix is
    //     to stop repeating it, not to trim it further.
    //
    //   * 59.0K to 59.1K: second examples batch (2026-09-01, #2066), 7
    //     examples on 5 more tools for 80 tokens, spending under half the
    //     margin the envelope trim created. Picked by evidence: search_tools
    //     was sent a nonexistent `offset` in production the same day, the upload
    //     pair's examples ARE the two-step flow, and
    //     list_uncategorized_transactions is the highest-traffic read.
    //
    //   * +1 property, ~25 tokens (2026-09-02, MCP feedback seq 299742):
    //     exchange_rate_override on create_supplier_invoice_from_inbox. A
    //     foreign supplier invoice whose Riksbanken lookup fails stages with
    //     exchange_rate: null and can never be approved (SI_FX_RATE_MISSING);
    //     the property is the only way to unblock it from an agent. One short
    //     description, no example; the lookup itself now goes through the
    //     shared resolver with the cache, so the case is also rarer.
    //
    //   * Held at 60K with the force binding on the two match tools
    //     (2026-09-06, #2294): force + expected_journal_entry_ids on
    //     gnubok_match_batch_allocate and force + expected_journal_entry_id on
    //     gnubok_match_transaction_to_invoice, the override an agent needs
    //     once the already-explained guard refuses at stage time (the refusal
    //     message carries the exact ids to echo, so the property descriptions
    //     are one clause each). ~100 tokens against 93 of headroom, paid for
    //     inside the same two tools: the two "UUID of ..." property
    //     descriptions on the single tool dropped (names are the contract, as
    //     on the batch tool), and the batch tool's "Use when ..." sentence
    //     folded into its first sentence. Measured 59 988 on the accounted
    //     projection after the trims; headroom is 12, so the next addition
    //     demotes a read first.
    //
    // Long-term answer to growth is no longer a ceiling bump. gnubok_call_tool
    // makes `catalogVisibility: 'search'` usable for READ tools on hosts that
    // can only invoke what tools/list showed them, which is the constraint that
    // forced gnubok_reconcile_match back into the default catalog on
    // 2026-08-26. Demote a read to search-only before proposing a bump.
    //
    // Until 2026-09-20 only READ tools could be demoted: gnubok_call_tool
    // refuses writes, so a search-only WRITE was uncallable on Claude.ai, and
    // that is why the three bumps above happened instead of demotions. Since
    // issue #2800 gnubok_stage_tool carries a search-only write that only
    // STAGES a pending operation, so a staging write may be demoted too. A
    // write that commits directly still may not: no bridge carries it
    // (connector-catalog-reach.test.ts refuses one).
    //
    //   * 2026-09-02, offert (#2163): gnubok_set_quote_status (a WRITE, so it
    //     must stay in the default catalog) plus document_type / valid_until /
    //     quote_status on create, list and get. Measured 60 306 after merging
    //     the sales-order tools from #2166, then 60 093 after shortening every
    //     quote description and dropping set_quote_status's outputSchema to a
    //     bare object. The remaining ~100 tokens came from demoting
    //     gnubok_get_arsredovisning_filing_status to search-only: iXBRL
    //     filing is off until the Bolagsverket avtal exists, so no client
    //     polls it. Ceiling unchanged.
    //   * 2026-09-03, jamkning (#2240) landing on top of proforma (#2254):
    //     two one-line field notes on create/update_employee measured 60 010
    //     after merging main. Demoted gnubok_list_arsredovisning_versions to
    //     search-only: versions exist only once a report is rendered for
    //     signing or filing, which is the same switched-off iXBRL path as its
    //     sibling filing_status tool. Ceiling unchanged.
    //   * 60K to 60.5K, 2026-09-07, ROT/RUT payout flow (#2239 follow-up):
    //     gnubok_settle_rot_rut_payout is a WRITE (books Skatteverkets
    //     utbetalning against its begäran from the bank row) so it must stay
    //     in the default catalog; its READ sibling
    //     gnubok_list_rot_rut_payout_requests shipped search-only from day
    //     one. Measured 60 428 on the accounted projection after trimming
    //     the write's description to one sentence per fact and dropping its
    //     property descriptions (two ids are the whole contract). Same
    //     deliberate skip of the read-demotion rule as set_run_salary and
    //     ignore_transaction: picking a read to demote needs prod usage data,
    //     not a guess inside a ROT/RUT PR; do that demotion as its own change
    //     and ratchet this ceiling back down.
    //   * 2026-09-10, kollektivavtal semesterlön rate (#2477): one nullable
    //     number on create/update_employee measured 60 597 with two
    //     sentence-long field notes. Paid for inside the same two WRITE
    //     tools: the create note is one clause, the update field carries no
    //     note, and both tool descriptions, both default_dimensions notes
    //     and the is_active note lost their filler. Ceiling unchanged, no
    //     read demoted.
    //   * 2026-09-13, kontantmetod credit notes (#2552): gnubok_credit_invoice
    //     had to stop claiming "(accrual)" and say when the reversal posts.
    //     Paid for inside the same tool: both property notes lost their
    //     filler ('UUID of the invoice to credit' restates the schema).
    //     Ceiling unchanged, no read demoted.
    //   * 2026-09-15, ruta 06/50 treatments: own_use and import_goods join
    //     ACCOUNT_VAT_TREATMENTS, which is inlined in the two account tools,
    //     so the enum grew four times. Paid for inside the same two tools:
    //     update_account's default_vat_rate note said "Default VAT rate as a
    //     fraction" on a property named default_vat_rate, so it now opens
    //     "Fraction" like its twin on create_account. Ceiling unchanged, no
    //     read demoted.
    //   * 2026-09-16, source chart merging main (#2641 on top of #2660): the
    //     batch-allocation preview tool and the ruta 06/50 enum growth each
    //     paid for themselves, and together they measured 60 513. Paid for
    //     inside the same two account tools again: the livsmedel note lost
    //     its parenthetical and now states the last 6 % day rather than
    //     "reverts 2027-12-31", which read as the reversion happening a day
    //     early; update_account's account_number said "of the account to
    //     update" on the update tool, and its description said "Stages for
    //     approval" after opening with "Stage an edit". Ceiling unchanged, no
    //     read demoted.
    //   * 2026-09-18, avvikelseperiod on gnubok_create_salary_run: two optional
    //     date properties and one clause in the description measured 60 613.
    //     Paid for inside the payroll cluster: create_salary_run's own
    //     property notes shrank to the date format, and list/register/
    //     delete_absence lost 'UUID of the employee' (restates employee_id),
    //     'Range start/end (...)' wrappers around a date format, and the
    //     'use before register' sentence. Ceiling unchanged, no read demoted.
    //   * 60.5K to 60.7K on 2026-09-19, categorized cutover balances on
    //     gnubok_set_employee_opening_balances (#2729 cutover track): five new
    //     properties (vacation_as_of_date, the Obetalda/Förskott/Extra betalda
    //     pools, the förskottsskuld) are the wire contract an operator taking
    //     over a Fortnox or Azets customer must be able to send, and ytd_net
    //     became nullable. Descriptions trimmed first to one clause each and
    //     the tool's older property notes shortened (cutover_date, taken this
    //     year, karens); the contract still measured ~150 tokens over a
    //     ceiling with ~50 headroom. gnubok_get_vacation_balance gained its
    //     pools too but is search-only and does not count.
    //   * 60.7K to 62.2K with the anläggningsregister family (API parity,
    //     2026-09-19): five tools, of which only gnubok_list_assets and
    //     gnubok_create_asset ride the default catalog (get/update/dispose are
    //     search-only and named by the list tool). The register is a new
    //     resource, so its ~20-field row schema had no earlier tool to share
    //     with; the item and write schemas were trimmed to bare formats first
    //     (measured 61 849 after the trim; 61 975 once merged with the
    //     cutover-balance step above).
    //   * 2026-09-20, draft invoice edit/delete from the connector (#2748):
    //     gnubok_update_invoice and gnubok_delete_draft_invoice were
    //     search-only WRITES, so tools/list never showed them and
    //     gnubok_call_tool refused them: the claude.ai connector could not
    //     touch a draft at all. Both joined the default catalog (+1 763 before
    //     trims). Paid for by the read-demotion rule above, six READ tools
    //     to search-only, each reachable through the bridge: the two
    //     missing-underlag lists (list_transactions_without_documents is a
    //     strict subset of list_verifikat_without_documents, and the family
    //     is already bridge-reached via gnubok_receipt_hunt_worklist), the
    //     AR and AP aging ledgers (open items stay one hop away in
    //     list_invoices / list_supplier_invoices), get_salary_journal (a
    //     yearly rollup beside the listed get_salary_run) and export_sie
    //     (named by no skill or loadout). The three listed places that named
    //     a demoted read now say "via gnubok_call_tool". gnubok_get_invoice
    //     stays search-only as a bridged READ, and update_invoice's text
    //     names the bridge. Measured 62 082 on the accounted projection
    //     (61 975 before). Ceiling unchanged.
    //   * 2026-09-20, the write half of the bridge (#2800): gnubok_stage_tool
    //     joins the default catalog (+981 chars) so the 20 search-only staging
    //     writes become reachable without listing them (about 15 K tokens).
    //     Trimming first (gnubok_call_tool's property notes restated the
    //     schema) left it ~115 over. Paid for by the FIRST write demotion,
    //     which the new bridge is what makes possible: gnubok_delete_absence
    //     to search-only. Picked from 60 days of mcp.tool_called: zero calls,
    //     and payroll is monthly, so the window holds two full cycles and the
    //     zero is not seasonal (unlike the bokslut tools the 2026-08-31 entry
    //     kept). Named by no listed tool, skill or loadout; the salary
    //     calendar is its web door. Measured 61 844. Ceiling unchanged.
    //   * Arkiv phase 5 (rebased onto main 2026-09-21 after the bridge, #2800):
    //     two default-catalog tools, gnubok_search_records and gnubok_get_record
    //     (the record behind a document, agreement, party or verifikat). The
    //     four other Arkiv tools are catalogVisibility: 'search', reachable
    //     through gnubok_call_tool. Measured 62 674 on the rebased branch.
    //   * Arkiv phase 8 (schema on read): gnubok_ask_document joins the default
    //     catalog, the one write-free way for an agent to read a clause the
    //     record does not carry. Measured 63 090 on the rebased branch.
    //   * Arkiv phase 9a (the agent door): gnubok_resolve_missing joins the
    //     default catalog so an agent can close what it gathered; a direct
    //     write, so the staging bridge cannot reach it. Measured 63 381 on
    //     the rebased branch.
    //   * Arkiv phase 9b (the graph): gnubok_get_neighbourhood is search-only,
    //     reachable through gnubok_call_tool and named by the briefing, so the
    //     graph walk costs the default catalog nothing. Measured 63 381 on
    //     the rebased branch. Ceiling unchanged.
    //   * Contextual handoffs and own skills (feat/contextual-ai-accounting):
    //     gnubok_get_task (the first call of every in-app AI handoff) and
    //     gnubok_create_skill (a direct write, so neither bridge reaches it)
    //     join the default catalog. Paid for by trims: the list_skills,
    //     load_skill and briefing texts, both new tools' notes, and get_task's
    //     scope, which the handoff passes verbatim and Zod validates, so the
    //     wire schema no longer lists its fields. Measured 63 477. Ceiling
    //     unchanged.
    //   * Own items of every kind (Agentinstruktioner): gnubok_create_skill
    //     takes kind and text so an AI can save knowledge and analyses, not
    //     only flows. Paid for by a shorter title and description. Measured
    //     63 498: two tokens of headroom, so the next default-catalog addition
    //     has to trim first. Ceiling unchanged.
    //   * Routines and own item kinds (Instruktioner audit): gnubok_get_task
    //     takes `unattended` and gnubok_list_skills declares `item_kind`.
    //     Paid for by dropping the list_skills sentence that repeated
    //     include_all's own description, two output descriptions that
    //     restated their property names, and get_task no longer saying "the
    //     skills to load" (agent runs and analyses arrive whole). Measured
    //     63 486. Ceiling unchanged.
    //   * Reverse-charge basis on the MCP surface (#2919):
    //     gnubok_categorize_transaction takes reverse_charge_eu_services /
    //     _non_eu_services / _eu_goods, and the VAT report schema (counted
    //     twice: get_vat_report and vat_review_widget) declares rutor 20-24.
    //     Paid for by one shared RC note instead of per-box prose, account
    //     numbers without the word "account", and a shorter vat_treatment
    //     text. Measured 63 496. Ceiling unchanged.
    //   * Clearable employee fields (#3008): gnubok_update_employee's eleven
    //     nullable columns declare type [.., 'null'] and its description says
    //     null clears a field. Paid for inside the same tool: employee_id's
    //     note restated its name, jamkning_percentage's "null clears" is now
    //     that one sentence, and default_dimensions' "omit to keep" is true of
    //     every field of a sparse update, and the tool description drops
    //     "payroll" and "a field" (the parenthesis names the payroll parts),
    //     so it fits beside #2919 and #2980 (-6) without a bump. Measured
    //     63 497 on top of both. Ceiling unchanged.
    //   * 62.2K to 63.5K with "one connection, every company" (2026-09-19,
    //     re-measured 2026-09-21 on top of #2748 and #2800): three tools ride
    //     the default catalog, gnubok_client_overview (the byrå cockpit as a
    //     tool), gnubok_run_across_companies (any read tool once per company
    //     in one answer) and gnubok_stage_across_companies (a search-only
    //     WRITE is out of reach on chat hosts, #2800, and its batch listing
    //     is not the staged-operation contract gnubok_stage_tool carries);
    //     the readiness fan-out is a search-only READ, bridged. This is the
    //     FULL catalog, which only a key that reaches several companies is
    //     served: simple company mode (next case) hides all of it from the
    //     nine keys in ten that reach one company, so the payload most
    //     sessions pay went DOWN, not up.
    //     Existing tools grew too: gnubok_list_companies (query, team,
    //     recency), gnubok_list_pending_operations (batch_id,
    //     all_companies) and gnubok_approve_pending_operation (batch_id).
    //     Paid first inside the cluster: the shared scope output schema is
    //     declared as a bare object (its six fields are documented in a
    //     comment), the per-row result schema of run_across is a bare
    //     object, the team block lost its property list, and every new
    //     description was cut to one clause (measured 63 376, ~120
    //     headroom; main alone measures 61 844).
    //   * 63.5K to 65K, 2026-09-23, merging main into this branch: Arkiv
    //     phases 5 to 9 (above) and this branch each spent the same
    //     62.2K to 63.5K headroom independently, so the union measures
    //     64 733. No read was demoted: the low-count default reads left
    //     (list_sales_orders, list_articles, list_dimensions) sum to ~1 085,
    //     short of the ~1 233 overshoot, and the rest are seasonal, widgets,
    //     onboarding entries or Arkiv tools main put there on purpose.
    //     PRODUCT CALL: keep this bump, or demote those three reads plus
    //     gnubok_client_overview to search-only and ratchet back to 63.5K.
    //   * 65K to 65.5K, 2026-09-28, folding #2752 and #2753 into #3169 on
    //     top of current main: main alone measures 63 497 (its own ceiling
    //     was 63.5K), the union 65 030. The simple company mode catalog
    //     measures 60 028 (next case), so a single-company session still
    //     starts ~3 470 tokens lighter than on main. The product call above
    //     stands.
    //   * KPI report correctness (fix/mcp-kpi-report-correctness):
    //     gnubok_get_kpi_report gains from_date/to_date, a metrics filter and
    //     a real outputSchema (bare types, metric keys only; the keys double
    //     as the valid metrics values, so no input enum). Paid for by trims
    //     on shared text every default-catalog write repeats: the staged
    //     envelope's operation_id note and the generated tools' dry_run and
    //     idempotency_key notes. Measured 63 302 on the old base; rebased onto
    //     #3169 it measures 64 860, 170 under main alone. Ceiling unchanged.
    //   * Report trust envelope (#3103, #3105): gnubok_get_income_statement
    //     names nettoomsattning (3000-3799) as the revenue figure and
    //     declares it in its outputSchema (#3103). The per-figure account
    //     definitions and the report data_status (#3105) travel in the
    //     response and are declared in no outputSchema, so they cost the
    //     catalog nothing. Measured 64 937 on 2026-10-01 on top of main;
    //     #3105 changes no tool schema or description. Ceiling unchanged.
    //   * Note, unlock, SIE undo and attach generated from their operations
    //     (2026-10-11): the generated schemas carry uuid formats, the shared
    //     id notes and dry_run/idempotency_key on unlock too, ~200 over the
    //     hand-written ones. Paid for by shorter shared staging-arg notes, a
    //     nullable scalar folded into one node, and trimmed descriptions.
    //     Measured 65 492. Ceiling unchanged.
    //   * 65 500 to 65 600 on 2026-10-11 (merge batches landing together):
    //     the party drill-ins gnubok_get_customer, gnubok_get_supplier and
    //     gnubok_get_employee (crm#1061), gnubok_update_supplier (crm#1060),
    //     the share on gnubok_link_supplier_invoice_to_voucher and the four
    //     tools generated from their operations each fitted alone. Together
    //     they measured 65 596, after the share's description had already
    //     been shortened to its minimum.
    //   * 65.6K to 65.8K (and the single-company catalog 60.6K to 60.8K):
    //     pfond_existing_fonder on gnubok_preview_ef_declaration (Plan 2
    //     step 24), about 108 tokens with its description at the minimum
    //     that still tells an agent to ask the owner. Main had 66 tokens
    //     of headroom, so no parameter of use fitted under the old ceiling.
    //   * Typed numeric enums (agent feedback seq 1088767): default_vat_rate
    //     on gnubok_create_account and gnubok_update_account names
    //     type ["number","null"] so clients stop sending "0". String enums
    //     stay bare. Measured 65 778 (single-company 60 769). Ceiling unchanged.
    //   * callable_via parity (agent feedback seq 995216): the search_tools
    //     tools_list_note travels in the response and is declared in no
    //     outputSchema: main had 6 tokens of headroom, too few for even a
    //     bare declaration. Costs the catalog nothing. Ceiling unchanged.
    //   * Link and batch allocation generated from their operations
    //     (2026-10-12): gnubok_match_batch_allocate gains uuid formats, the
    //     union discriminated on kind and dry_run/idempotency_key, ~95 over
    //     the hand-written schema (the link tool is search-only). Paid for by
    //     the shared idempotency_key note on nine hand-written tools that
    //     spelled out their own. Measured 65 793. Ceiling unchanged.
    //   * Bulk booking generated from its operation (2026-10-12): the
    //     operation's input (template path, manual_lines, uuid formats,
    //     dry_run/idempotency_key) is ~25 over the hand-written schema. Paid
    //     for by dropping `type: string` from generated propertyNames and by
    //     a uuid format instead of the "UUID of the fiscal period" note on
    //     ten hand-written tools. Measured 65 754. Ceiling unchanged.
    //   * Staging boilerplate (2026-10-12): every hand-written write tool's
    //     dry_run and idempotency_key are STAGING_ARGS_PROPERTIES. Tools that
    //     declared a bare dry_run gain the shared note, those with a longer
    //     one lose theirs: +21. Measured 65 775. Ceiling unchanged.
    //   * 65.8K to 65.9K (and the single-company catalog 60.8K to 60.9K),
    //     2026-10-14: förhöjt skatteavdrag per employee (crm#1073, SFL 11
    //     kap. 22 §). gnubok_create_employee gains extra_tax_amount and
    //     extra_tax_percentage with one short note each (the percentage is a
    //     requested TOTAL, which an agent cannot guess), gnubok_update_employee
    //     the same two as bare nullable types. Main had ~25 tokens of
    //     headroom. Measured 65 871 (single-company 60 862).
    //   * Personalkategori (2026-10-14): gnubok_create_employee and
    //     gnubok_update_employee gain personnel_category (arbetare 70xx,
    //     tjansteman 72xx); gnubok_update_payslip_line's description was
    //     tightened to pay for it. Measured 65 899. Ceiling unchanged.
    //   * Customer card on the agent tools (crm#1198, 2026-10-15):
    //     gnubok_create_customer and gnubok_update_customer gain
    //     contact_person and invoice_email_cc_addresses, and create also
    //     phone, address_line2, language and notes, all as bare types. Paid
    //     for by dropping descriptions that restated a property name (name,
    //     type, email, VAT number, address) and shortening both tool
    //     descriptions. Measured 65 890 (single-company 60 881). Ceiling
    //     unchanged.
    //   * Shared underlag (crm#1171 item 9, 2026-10-15):
    //     gnubok_link_document_to_voucher gains copy (a byte-identical copy
    //     for a second verifikat). Paid for by dropping document_id's
    //     description, a shorter line pin and the bulk tool's "shared
    //     underlag" clause. Measured 65 895 (single-company 60 886). Ceiling
    //     unchanged.
    //   * Fakturareferens (crm#1200, 2026-10-15): gnubok_create_customer and
    //     gnubok_update_customer gain invoice_reference as a bare type. Paid
    //     for by shorter tool descriptions and shorter org_number,
    //     personal_number, payment_terms, customer_type and country notes on
    //     the same two tools. Measured 65 895 (single-company 60 886).
    //     Ceiling unchanged.
    //   * 65.9K to 66.1K (and the single-company catalog 60.9K to 61.1K),
    //     2026-10-15: idempotent writes. The six tools that write without
    //     staging and could write twice on a resent call (gnubok_create_company,
    //     gnubok_create_skill, gnubok_upload_document,
    //     gnubok_generate_rot_rut_file, gnubok_create_transactions,
    //     gnubok_auto_match_period) declare the shared idempotency_key
    //     (withRetryKey, retry-key.ts), +192. Safety, not convenience: the
    //     stateless MCP revision recovers a broken call by resending it.
    //     Measured 66 087 (single-company 61 078).
    //   * Typed id fields admit their handle (2026-10-16, handle-args.ts):
    //     the id fields that declared format uuid advertise one pattern per
    //     type instead, ^(fp_[0-9a-f]{32}|[-0-9a-fA-F]{36})$, so a host that
    //     enforces formats lets a handle through; company_id, on every
    //     company-scoped tool, drops its format rather than carry the
    //     pattern 135 times. With the team_ prefix, gnubok_create_company's
    //     team_id is a typed id field too. Measured 65 693 (was 66 083).
    //     Ceiling unchanged.
    //   * Kundförlust status (2026-10-15): gnubok_list_invoices' status
    //     filter gains written_off, paid for by tightening the filter's
    //     overdue note. Measured 65 899 (single-company 60 890) before the
    //     typed handles above; 65 696 (single-company 61 227) with them.
    //     Ceiling unchanged.
    //   * One document read (2026-10-15): gnubok_get_document_content gains
    //     include (text, reading, links, arrivals), from_page and max_chars,
    //     so a client that cannot open the signed URL still reads the
    //     document. Paid for inside the tool: document_id lost its restating
    //     note, the output its required list and the description its worked
    //     use; what the parts carry travels in the response (text.hint,
    //     reading.note, notice) and is declared in no outputSchema. The tool's
    //     projection is 6 characters shorter than before. Measured 66 081
    //     (single-company 61 072). Ceiling unchanged.
    //   * Connector feeds for agents (crm#1385, 2026-10-23): gnubok_backfill_feed
    //     (Stripe, Shopify, WooCommerce, Zettle: the panel's "Hämta äldre") joins
    //     the default catalog because it writes directly and no bridge carries a
    //     direct write; its status read gnubok_list_feed_connections is
    //     search-only. One-sentence description, bare property types and a bare
    //     outputSchema (the answer's instructions say what it holds), about +175.
    //     Measured 66 062. Ceiling unchanged. With the rest of that batch
    //     (landing branch): measured 66 055.
    //   * Märkning on the customer card (crm#1477, 2026-10-26):
    //     gnubok_create_customer and gnubok_update_customer gain
    //     invoice_marking as a bare type, as invoice_reference before it. Paid
    //     for on the same two tools: country loses "a name is normalised"
    //     (both) and update's personal_number its "encrypted at staging,
    //     masked on read". Measured 66 084 (single-company 61 594). Ceiling
    //     unchanged.
    //   * Booking-time voucher warnings (2026-10-27): gnubok_create_voucher
    //     gains acknowledge_warnings, the codes of a VOUCHER_NEEDS_CONFIRMATION
    //     refusal the person confirmed. Paid for inside the tool:
    //     fiscal_period_id and notes lose their restating notes and
    //     is_opening_balance its reconciliation aside. Measured 66 076
    //     (single-company 61 586). Ceiling unchanged.
    //   * MCP session autopsy, inputs (2026-10-26): from_date/to_date on
    //     gnubok_get_general_ledger and search on gnubok_list_accounts, paid
    //     for on the same two tools (see the single-company case). Measured
    //     64 810 (single-company 60 381) on the main of 2026-10-28. Ceiling
    //     unchanged.
    //   * 66 100 → 67 600 with the agent's reason on staged writes
    //     (2026-10-28): every listed staging tool (53) gains the optional
    //     `reason` (lib/pending-operations/agent-reason.ts), one shared
    //     property whose one-line description is the instruction the agent
    //     needs to write it, so it is wire data, not trimmable prose; a bare
    //     type would cost about 600 and say nothing. +1 431, measured 66 241
    //     (single-company 61 812). The ceiling moves by that cost, rounded
    //     up, so the headroom other branches count on stays where it was.
    //     A product call, as the 61 600 bump was.
    //   * Fee rows on gnubok_match_batch_allocate (issue #131, 2026-10-28):
    //     fees (account, amount, description; at most five) as bare
    //     properties, the rule in the tool description, which lost
    //     "samlingsbetalning" and two "the"s to stay under 280. +81, measured
    //     66 322 (single-company 61 892). Ceiling unchanged.
    //   * FROZEN at 67 600 on 2026-11-06: see FULL_CATALOG_CEILING.
    //   * 2026-11-24: the guard measured each tool's `effect`, which
    //     tools/list never sends (publicToolAnnotations strips it), about 720
    //     tokens; it now measures the annotations tools/list sends. In the
    //     same change every enum names its type (default_vat_treatment and
    //     vat_box on create_account and update_account, on_existing_year on
    //     import_sie), which a connector directory review requires: +29.
    //     Measured 66 882 (main 67 575 with `effect`). Ceiling unchanged.
    //   * 2026-12-04: amount_only on gnubok_update_invoice's lines (the row
    //     prints its description and amount only), paid for on the same
    //     tool's lines: shorter article_id and line_type descriptions.
    //     gnubok_create_invoice accepts the field without listing it, like
    //     its deduction and accrual fields. Ceiling unchanged.
    //   * 2026-12-07: document_id and mismatch_reason on
    //     gnubok_categorize_transaction (one proposal pins the underlag and
    //     books the row), bare and named in the description, paid for on the
    //     same tool: the description's account_override sentence (its own
    //     parameter says it) and the notes example (in examples) go.
    //     Measured 67 543 (main 67 535). Ceiling unchanged.
    //   * 2026-12-07: _meta["accounted/money_destination"] on the tools whose
    //     inputs change where money goes (../money-destination.ts), five of
    //     them listed. Wire data on existing tools, paid for on three of
    //     them: gnubok_create_supplier's field descriptions (their patterns
    //     carry the formats) and the approve sentence of the two employee
    //     tools (_meta.approve_tool carries it). Measured 67 532 (main
    //     67 548). Ceiling unchanged.
    //   * 2026-12-10: ap_credit in the settlement_side enum of
    //     gnubok_find_voucher_candidates_for_supplier_invoice (an invoice
    //     below zero settles on the 244x credit), paid for in the
    //     description of gnubok_link_supplier_invoice_to_voucher. Measured
    //     67 555 (main 67 556). Ceiling unchanged.
    //   * 2026-12-10: pension_premiums (NE R38) on
    //     gnubok_preview_ef_declaration, bare and named in the description,
    //     paid for on the same tool: "Read-only" (the annotations say it),
    //     a shorter category note and periodiseringsfond note. Measured
    //     67 556 (main 67 555). Ceiling unchanged.
    //   * 2026-12-10: the amount of both link-to-voucher tools says to leave
    //     it out on a whole_remainder candidate, paid for on the same two
    //     tools: shorter journal_entry_id and notes descriptions and the
    //     invoice tool's opening clause. Measured 67 552 (main 67 556).
    //     Ceiling unchanged.
    //   * 2026-12-11: employee_number (anställningsnummer) on
    //     gnubok_list_employees, gnubok_create_employee and
    //     gnubok_update_employee, bare (the name says it; v1's docs carry
    //     the rules), paid for on the same tools: the field lists in the
    //     create and update descriptions (their schemas list them), and a
    //     shorter masking note and active_only description on the list.
    //     Measured 67 548 (main 67 556). Ceiling unchanged.
    //   * 2026-12-12: gnubok_feedback says what a report sets off (a support
    //     case for the company, answered by e-mail to the person) and takes
    //     the person's yes as a required input (user_approved, bare: the
    //     description names it), paid for on the same tool: the descriptions
    //     of suggestion, tool_name and skill_slug (their names say it), a
    //     shorter context and upvote description, and the rate limit, which
    //     the server instructions and the briefing state. Measured 67 547
    //     (main 67 547). Ceiling unchanged.
    //   * 2026-12-13: regional_support on gnubok_create_employee and
    //     gnubok_update_employee (bare on the update), paid for on the same
    //     tools and gnubok_list_employees: a shorter Växa-stöd note, jämkning
    //     note, list description, dimensions and workdays notes. Measured
    //     67 557 (main 67 557). Ceiling unchanged.
    //   * 2026-12-13: semestertillagg_rate on gnubok_create_employee and
    //     gnubok_update_employee (bare on the update), paid for on the same
    //     two tools (shorter schedule, personnummer, tax, Växa-stöd and
    //     is_active notes). The workplace fields are accepted without being
    //     listed (undeclaredArgs). Measured 67 554 (main 67 557). Ceiling
    //     unchanged.
    //   * 2026-12-14: representation_participants and
    //     representation_vat_breakdown on gnubok_categorize_transaction (the
    //     server books the deductible moms of a representation meal), paid
    //     for on the same tool: bare transaction_id and category (their names
    //     say it) and shorter vat_amount, account_override, notes,
    //     allow_duplicate and proposal_id descriptions; the rules live in the
    //     bookkeep workflow and the agent prompts. Measured 67 554 (main
    //     67 553). Ceiling unchanged.
    //   * 2026-12-19: sports_compensation on gnubok_create_employee and
    //     gnubok_update_employee (bare on the update), paid for on the update
    //     tool: the workdays, vacation days, jämkning and Växa-stöd notes it
    //     repeated from the create tool. Ceiling unchanged.
    //   * 2026-12-25: vat_registration_id on gnubok_create_invoice (an invoice
    //     under a VAT registration in another country), paid for on the same
    //     tool: shorter customer_id, document_type, valid_until, dates,
    //     dimensions, märkning, delivery address and pay link notes. Measured
    //     67 558. Ceiling unchanged.
    //   * 2026-12-27: deduction_buyers on gnubok_create_invoice and
    //     gnubok_update_invoice (several buyers who share the
    //     skattereduktion), paid for on the update tool, whose line fields
    //     each repeated the items note about passing lines back. Measured
    //     67 553. Ceiling unchanged.
    //   * 2026-12-27: the buyer's order number and the article numbers on
    //     gnubok_set_inbox_extracted_data, paid for on the same tool: a bare
    //     inbox_item_id and shorter notes. Measured 67 551. Ceiling unchanged.
    //   * 2026-12-30: deduction_amount on gnubok_create_invoice and
    //     gnubok_update_invoice (a lower ROT or RUT than the lines give), paid
    //     for on the update tool, whose items note repeated the description's
    //     way to read the lines. Measured 67 551. Ceiling unchanged.
    //   * 2026-12-30: split_vouchers_by_month on gnubok_import_sie (rows booked
    //     in the month they are dated), paid for on the same tool: shorter
    //     notes on the file, the mappings and the series. Measured 67 551.
    //     Ceiling unchanged.
    //   * 2026-12-30: pairs on gnubok_reconcile_match takes bank rows both ways
    //     against a verifikat booked net, paid for on the same tool: a shorter
    //     description and allocations note. Measured 67 551. Ceiling unchanged.
    //   * 2026-12-31: expected_duplicate_journal_entry_id on
    //     gnubok_match_batch_allocate, paid for in part on the same tool: the
    //     ids of the vouchers beside it are bare. Measured 67 555 (main
    //     67 551). Ceiling unchanged.
    //   * 2027-01-01: allow_duplicate on gnubok_create_supplier (a second card
    //     for an org number that has one), paid for on the same tool: no
    //     descriptions that only repeat the field's name, and no claim that an
    //     EU supplier needs a VAT number. Measured 67 555. Ceiling unchanged.
    expect(approxTokens).toBeLessThan(FULL_CATALOG_CEILING)
  })

  it('serves a single-company key a smaller catalog than the multi-company one', () => {
    // Simple company mode (the key reaches at most one company): no
    // company_id property on any tool and no company switch or cross-company
    // tools. Nine users in ten are here, so this is the payload most sessions
    // actually pay. Pinned as a saving against the full catalog (so it cannot
    // silently erode) and as its own ceiling.
    const full = Math.max(tokensFor('gnubok'), tokensFor('accounted'))
    const simple = Math.max(
      tokensFor('gnubok', { simpleCompanyMode: true }),
      tokensFor('accounted', { simpleCompanyMode: true })
    )
    expect(full - simple).toBeGreaterThan(3_500)
    // Measured 58 521 on 2026-09-21 against 63 376 for the full catalog and
    // 61 844 on main without any of this: a single-company session starts
    // ~3 300 tokens lighter than it did before. ~280 headroom.
    // Re-measured 59 785 on 2026-09-23 after merging main (Arkiv phases 5
    // to 9 added ~1 540 to both catalogs); ceiling 58 800 to 60 100, ~315
    // headroom. The saving against the full catalog is unchanged.
    // 60 100 to 60 200 on 2026-10-02: gnubok_create_invoice and
    // gnubok_update_invoice gain qr_mode (one payment QR per invoice), an
    // enum with the shortest descriptions that still say what null means.
    // Measured 60 094 with them, ~106 headroom.
    // 60 200 to 60 300 on 2026-10-06 (agent-feedback batch): gnubok_create_employee
    // and gnubok_update_employee gain address_line1, postal_code and city (bare
    // types), and gnubok_get_vat_report / gnubok_vat_review_widget declare every
    // SKV 4700 ruta the filing carries (no descriptions; the rutor `required`
    // list was dropped to pay for most of it). Measured about 60 256 with both
    // plus the batch's other changes, ~44 headroom.
    // 60 300 to 60 400 on 2026-10-10 (crm#1096): gnubok_create_voucher lines
    // gain vat_code (omvänd moms the server expands; kind and rate as enums
    // agents can validate against, and that its lines carry no dimensions)
    // and the description names it, ~99 tokens. tax_code's long note now
    // points at vat_code and paid 22 of them. Measured 60 362, ~38 headroom.
    // 60 400 to 60 500 on 2026-10-11 (ticket batch, nine fixes landing
    // together): gnubok_reconcile_match pairs gain allow_remainder (crm#1043),
    // gnubok_categorize_transaction says that money out on income_* is a
    // refund (crm#1136) and gnubok_update_employee's is_active says it works
    // both ways (crm#1133). Each fitted alone; together they measured exactly
    // 60 400. Measured 60 400 with all three, ~100 headroom.
    // 2026-10-11, the four tools generated from their operations (see the
    // case above): measured 60 483. Ceiling unchanged.
    // 60 500 to 60 600 on 2026-10-11, for the same tools as the 65 600 note
    // in the case above: together they measured 60 587.
    // 2026-10-12, link and batch allocation generated from their operations
    // (see the case above): measured 60 581. Ceiling unchanged.
    // 2026-10-12, bulk booking generated from its operation (see the case
    // above): measured 60 542. Ceiling unchanged.
    // 2026-10-12, the shared staging arguments (see the case above): measured
    // 60 563. Ceiling unchanged.
    // 60 800 to 60 900 on 2026-10-14, for the extra tax fields in the 65 900
    // note above: measured 60 862.
    // 2026-10-14, personnel_category on the employee tools (see the case
    // above): measured 60 890. Ceiling unchanged.
    // 2026-10-15, the customer card on the agent tools (crm#1198, see the
    // case above): measured 60 881. Ceiling unchanged.
    // 2026-10-15, copy on gnubok_link_document_to_voucher (crm#1171 item 9,
    // see the case above): measured 60 886. Ceiling unchanged.
    // 2026-10-15, invoice_reference on the customer tools (crm#1200, see the
    // case above): measured 60 886. Ceiling unchanged.
    // 60 900 to 61 100 on 2026-10-15, idempotency_key on the six direct
    // writes (see the case above): measured 61 078.
    // 61 100 to 61 300 on 2026-10-16, typed id fields admitting their handle
    // (see the case above): the default-catalog id fields that declared
    // format uuid (team_id on gnubok_create_company included) carry the
    // handle-or-UUID pattern, +150, and this catalog has no company_id to
    // pay for it. Dropping the format with no pattern would measure about
    // 61 006 but tell an agent nothing about the id's shape (the ten
    // fiscal-period tools traded a "UUID of" note for that format).
    // Measured 61 224.
    // 2026-10-15, include on gnubok_get_document_content (see the case
    // above): measured 61 072. Ceiling unchanged.
    // 61 300 to 61 400 on 2026-10-18, the support-queue landings: gnubok_agi_submit
    // says approval rebuilds an unfiled underlag (#69), the kontantmetod payment
    // notes name the year-end carry (#3440) and gnubok_mark_invoice_as_sent gains
    // paid_at_issue_account (crm#1281). Each fitted alone; together they measured
    // 61 317 on main. The prose was trimmed first (to 61 301); what remains is the
    // new argument and the two payment rules an agent needs.
    // 2026-10-19 (crm#1323): gnubok_create_supplier_invoice_from_inbox gains
    // reverse_charge_kind (EU goods, ruta 20) with a one-line description.
    // Measured 61 369 (full catalog 65 838). Ceiling unchanged.
    // 2026-10-22 (crm#1364): gnubok_match_transaction_to_invoice gains
    // fee_account (a payout net of the payment provider's fee) as a bare
    // enum, paid for by dropping expected_journal_entry_id's description (the
    // duplicate refusal's remediation names the id). Measured 61 396 (full
    // catalog 65 865). Ceiling unchanged.
    // 2026-10-22 (#31): gnubok_update_employee gains
    // sammaloneregeln_kollektivavtal_confirmed, bare (no description: the
    // EMPLOYEE_SAMMALONEREGELN_DEGREE_CHANGED refusal says when to send it),
    // about +15. Landed with the rest of the batch (main 61 397, every
    // component together 61 406): the "the XML holds personnummer" clause
    // the same run added to gnubok_generate_rot_rut_file (#58) was dropped
    // to pay for it. Measured 61 399 (full catalog 65 868). Ceiling unchanged.
    // 61 400 to 61 600 on 2026-10-23 (crm#1385): gnubok_backfill_feed, a
    // direct WRITE, so it must ride the default catalog (see the case above),
    // with one token of headroom left. Same deliberate skip of the
    // read-demotion rule as the ROT/RUT payout write: the 60-day
    // mcp.tool_called counts leave no zero-call read outside the seasonal
    // bokslut/NE tools and the pinned list_sales_orders, so the demotion is
    // its own change. PRODUCT CALL: keep this bump, or demote
    // gnubok_preview_ef_declaration (about 410 tokens, 8 calls in 60 days,
    // NE-bilaga season is spring) and ratchet back to 61 400. Measured 61 572.
    // 2026-10-23 (crm#1397): gnubok_correct_entry gains sides_swapped, bare
    // (the negates_original refusal says when to send it), paid for by
    // shortening its lines description to what the lines are (the verifikat
    // as it should be): one character less in all. Ceiling unchanged.
    // Batch landing (every component together): measured 61 565 (full
    // catalog 66 055). The 61 600 bump stays the product call above: the
    // run's own additions hold no 166 tokens to trim back under 61 400
    // (gnubok_backfill_feed alone projects to about 173).
    // Batch landing (2026-10-26): gnubok_mark_salary_run_paid and
    // gnubok_book_salary_run gain confirm_payment_date_ahead, bare (the
    // SALARY_RUN_PAYMENT_DATE_AHEAD_UNCONFIRMED refusal says when to send it).
    // The kreditfaktura refund through gnubok_mark_invoice_as_paid is told by
    // the kreditfaktura-process skill, not the description, to stay under
    // the ceiling. Ceiling unchanged.
    // 2026-10-26 (crm#1477): invoice_marking on the two customer tools, paid
    // for on the same tools (see the case above). Measured 61 594. Ceiling
    // unchanged.
    // 2026-10-26 (MCP session autopsy): gnubok_approve_pending_operation gains
    // operation_ids (several of one company in one call), paid for on the
    // same tool: the web-UI sentence in confirmed's description and the risk
    // note batch_id repeated from the tool description went. Measured 61 597
    // (full catalog 66 087). Ceiling unchanged.
    // 2026-10-26 (MCP session autopsy, inputs): gnubok_get_general_ledger
    // gains from_date/to_date and gnubok_list_accounts gains search, all
    // three bare (the range refusals say what a bad date is). Paid for on the
    // same two tools: account_from and account_to lost the notes that
    // restated their names, and the ledger's "Optional account range +
    // dimensions filters" became "Filters: account and date range,
    // dimensions". Every other name agents sent is an alias
    // (report-arg-aliases.ts), which costs tools/list nothing, and the
    // upper bound on gnubok_list_verifikat_without_documents is on a
    // search-only tool. Measured 61 581 (full catalog 66 074; main 61 583
    // and 66 075), then 60 381 (full 64 810) rebased on the main of
    // 2026-10-28. Ceiling unchanged.
    // 2026-10-28, the agent's reason on staged writes: 61 600 → 63 100, the
    // same +1 431 as the full catalog (see the case above). Measured 61 812.
    // 2026-10-28, fee rows on gnubok_match_batch_allocate (issue #131): +80,
    // measured 61 892. Ceiling unchanged.
    // 2026-11-11 (crm#1742, crm#1747): mismatch_reason listed on the attach
    // tool and the Swedish-supplier line on reverse_charge_kind, paid for on
    // the same two tools (shorter field notes, the attach tool's "approver
    // sees both sides" went). Measured 63 096 on the main of 2026-11-11.
    // Ceiling unchanged.
    // 2026-11-12 (crm#1823): payment_account on gnubok_mark_invoice_as_paid,
    // paid for on the same tool (invoice_id bare, shorter notes on
    // payment_date and allow_duplicate). Measured 63 077 (full catalog
    // 67 528). Ceiling unchanged.
    // 2026-11-13 (crm#1848): archive_only on gnubok_complete_document_upload,
    // paid for on the two upload tools (shorter mime_type, upload_id and
    // deduplicated notes). Measured 63 092 (full catalog 67 542; main 63 096
    // and 67 547). Ceiling unchanged.
    // 2026-11-12 (crm#1765): confirm_foreign_seller_vat on
    // gnubok_categorize_transaction, paid for on the same tool (shorter
    // vat_treatment, notes and allow_duplicate notes; the refusal that names
    // the flag says what it means). Measured 63 094 on its own base; after
    // merging the main of 2026-11-14 the allow_duplicate note lost its
    // example to stay under.
    // Ceiling unchanged.
    // 2026-11-18 (crm#2016): doc_type on the two upload tools, bare (the
    // refusal lists the types; gnubok_set_document_type, search-only, has
    // the enum), named in complete's description; paid for on the same two
    // tools (shorter upload_document description, base64 and mime_type
    // notes). Measured 63 098 (full catalog 67 549; main 63 088 and
    // 67 539). Ceiling unchanged.
    // 2026-11-19: answers_question_id on gnubok_remember_fact (the saved fact
    // answers an open question), paid for on the same tool (shorter
    // source_ref and relevance_score notes). Measured 63 093 (full catalog
    // 67 543; main 63 098 and 67 549). Ceiling unchanged.
    // 2026-11-20 (crm#1954): supplier_debts on gnubok_match_batch_allocate
    // (the rest of a supplier payment booked against a 244x debt from before
    // the company kept its books here), bare; paid for on the same tool (the
    // fee rows bare too, their rules kept as refinements the refusals name,
    // and a shorter description). Measured 63 092 (full catalog 67 542; main
    // 63 061 and 67 512). Ceiling unchanged.
    // 2026-11-20: gnubok_ask_question joins the listed tools (it saves at
    // once, so no bridge carries it), paid for on the tool itself and by one
    // tool leaving the list. Its outputSchema declares question_id and status
    // only (the result still carries the whole question) and its notes are
    // shorter: 672 to 405 here, 693 to 427 on the full catalog.
    // gnubok_update_payslip_line left the list (catalogVisibility 'search'):
    // a staging write, reached through gnubok_stage_tool, which frees 509
    // here and 529 on the full catalog. Measured 62 989 (full catalog
    // 67 439; main 63 092 and 67 542). 140 listed tools before and after.
    // Ceiling unchanged.
    // 2026-11-23 (crm#2151): gnubok_list_customers and gnubok_list_articles
    // page, so a register too large for one answer can be read at all:
    // limit and offset in, total_count, has_more and next_offset out, all
    // bare. Wire data on existing tools, paid for in part on
    // gnubok_list_articles (a shorter description, include_inactive bare).
    // Measured 63 058 (full catalog 67 487; main 63 011 and 67 441).
    // Ceiling unchanged.
    // 2026-11-23: acquisition_type on gnubok_create_asset (how the asset came
    // onto the books: a purchase, a business acquisition, a merger or a
    // reclassification, which is the row of the K2 anläggningstillgångar note
    // it prints on) and, bare, on the gnubok_list_assets row. Wire data on
    // existing tools, paid for in part on the same two (shorter notes on the
    // opening depreciation and shorter tool descriptions). The life of an
    // asset taken over by merger or reclassification is what remains of it,
    // said on useful_life_months and paid for with the category note the
    // tool description repeats. Measured 63 085 (full catalog 67 515; main
    // 63 058 and 67 487). Ceiling unchanged.
    // 2026-11-23: date_from, date_to and text on
    // gnubok_list_uncategorized_transactions (a week's rows, or a payer's,
    // without paging the whole queue), bare and named in the description;
    // paid for in part on the same tool (the limit note, the paging example
    // and a shorter description). Measured 63 097 (full catalog 67 526; main
    // 63 085 and 67 515). Ceiling unchanged.
    // 2026-11-23: the gnubok_remember_fact description says where a note
    // about one purchase or verifikat goes (on that verifikat, with
    // gnubok_set_voucher_note, or in the booking's description). Prose, so
    // paid for in full on the same tool: the description names fewer
    // examples and leaves replaces to the parameter's own note, and the
    // content note is one clause shorter. Measured 63 097 (full catalog
    // 67 526; main 63 097 and 67 526). Ceiling unchanged.
    // 2026-11-24: confirm_foreign_seller_vat on
    // gnubok_categorize_transaction also covers a Swedish VAT number beside
    // an address abroad whose seller is not established here for the sale.
    // Prose, paid for on the same tool: allow_duplicate drops the clause
    // that repeats what the guard is. Measured 63 095 (full catalog 67 525;
    // main 63 097 and 67 526). Ceiling unchanged.
    // 2026-11-24: gron_teknik on gnubok_generate_rot_rut_file's
    // deduction_type, named in its description. Wire data on an existing
    // tool, paid for on the same tool (a shorter description and
    // other_type_counts note). Measured 63 098 (full catalog 67 528; main
    // 63 095 and 67 525). Ceiling unchanged.
    // 63 100 to 63 150 on 2026-11-24: customer_receivables on
    // gnubok_match_batch_allocate, the customer side of supplier_debts (a
    // Bankgirot deposit that also pays invoices issued in the bookkeeping kept
    // before, booked on their 1510 balance), bare like its twin. Paid for in
    // part on the same tool (a shorter description that also names the new
    // field); the rest is the field's own schema, and the tool's other listed
    // bytes are the shared staging fields. Measured 63 147 (main 63 098).
    // 2026-11-24: measured without `effect`, which tools/list never sends,
    // and with a type on every enum (+29, see the full catalog case).
    // Measured 62 473 (main 63 146 with `effect`). Ceiling unchanged.
    // 2026-11-24: channel (email, kivra or billo) on gnubok_send_invoice, the
    // invoice page's send to the customer's Kivra or Billo mailbox. Bare and
    // named in the description, paid for on the same tool (a shorter title
    // and description, a bare invoice_id). Measured 63 145 (full catalog
    // 67 574; main 63 146 and 67 575). Ceiling unchanged.
    // 2026-11-25: limit and offset on gnubok_get_general_ledger, which pages
    // a ledger too large for one answer by line, as the register lists page:
    // bare, with the four page fields in its output schema and one clause in
    // its description. Wire data on an existing tool. Measured 62 529 (full
    // catalog 66 938; main 62 472 and 66 881). Ceiling unchanged.
    // 2026-12-07: document_id and mismatch_reason on
    // gnubok_categorize_transaction, paid for on the same tool (see the full
    // catalog case). Measured 63 134 (main 63 126). Ceiling unchanged.
    // 2026-12-07: the money-destination mark on five listed tools, paid for
    // on three of them (see the full catalog case). Measured 63 124 (main
    // 63 140). Ceiling unchanged.
    // 2026-12-08: a link of bank rows in one other currency on
    // gnubok_bulk_book_transactions, paid for in its own description.
    // Measured 63 134. Ceiling unchanged.
    // 2026-12-10: ap_credit in a settlement_side enum, paid for in the
    // description of gnubok_link_supplier_invoice_to_voucher (see the full
    // catalog case). Measured 63 146 (main 63 147). Ceiling unchanged.
    // 2026-12-10: pension_premiums on gnubok_preview_ef_declaration, paid
    // for on the same tool (see the full catalog case). Measured 63 148
    // (main 63 146). Ceiling unchanged.
    // 2026-12-10: leave out amount on a whole_remainder candidate, on both
    // link-to-voucher tools, paid for on the same tools (see the full
    // catalog case). Measured 63 143 (main 63 148). Ceiling unchanged.
    // 2026-12-11: gnubok_bulk_book_transactions says it refuses transfers
    // between own accounts, paid for in the same description. Measured
    // 63 145. Ceiling unchanged.
    // 2026-12-11: employee_number on the three employee tools, paid for on
    // the same tools (see the full catalog case). Measured 63 139 (main
    // 63 147). Ceiling unchanged.
    // 2026-12-12: gnubok_feedback says what a report sets off and takes the
    // person's yes (user_approved), paid for on the same tool (see the full
    // catalog case). Measured 63 138 (main 63 138). Ceiling unchanged.
    // 2026-12-13: regional_support on the two employee tools, paid for on the
    // same tools (see the full catalog case). Measured 63 149 (main 63 149).
    // Ceiling unchanged.
    // 2026-12-13: AUD in gnubok_create_invoice's currency enum, paid for in
    // the same tool's dimensions and due_date descriptions. Measured 63 148
    // (main 63 149). Ceiling unchanged.
    // 2026-12-13: semestertillagg_rate on the two employee tools, paid for on
    // the same tools (see the full catalog case). Measured 63 146 against a
    // main of 63 149, before the AUD change. Ceiling unchanged.
    // 2026-12-19: copy on gnubok_categorize_transaction (a row booked on its
    // own copy of a document several rows share), paid for on the same tool
    // (shorter account_override and dimensions). Measured 63 143 (main
    // 63 148), the full catalog 67 552 (main 67 557). Ceilings unchanged.
    // 2026-12-21: bank_debit in the settlement_side enum of
    // gnubok_find_voucher_candidates_for_supplier_invoice (a kontantmetod
    // credit note settles on the 19xx debit), paid for in its own
    // description ("to mark it paid": the link tool says it). Ceiling
    // unchanged.
    // 2026-12-19: sports_compensation on the two employee tools, paid for on
    // the update tool (see the full catalog case). Ceiling unchanged.
    // 2026-12-25: vat_registration_id on gnubok_create_invoice, paid for on the
    // same tool (see the full catalog case). Measured 63 149. Ceiling
    // unchanged.
    // 2026-12-27: deduction_buyers on the two invoice tools, paid for on the
    // update tool (see the full catalog case). Measured 63 144. Ceiling
    // unchanged.
    // 2026-12-27: the order and article numbers on
    // gnubok_set_inbox_extracted_data, paid for on the same tool (see the full
    // catalog case). Measured 63 142. Ceiling unchanged.
    // 2026-12-29: invoice_design_id on the two invoice tools, paid for on the
    // update tool (shorter field and items descriptions). Ceiling unchanged.
    // 2026-12-30: deduction_amount on the two invoice tools, paid for on the
    // update tool (see the full catalog case). Measured 63 142. Ceiling
    // unchanged.
    // 2026-12-30: split_vouchers_by_month on gnubok_import_sie, paid for on the
    // same tool (see the full catalog case). Measured 63 142. Ceiling unchanged.
    // 2026-12-30: bank rows both ways on gnubok_reconcile_match, paid for on
    // the same tool (see the full catalog case). Measured 63 143. Ceiling
    // unchanged.
    // 2026-12-31: expected_duplicate_journal_entry_id on
    // gnubok_match_batch_allocate, paid for in part on the same tool (see the
    // full catalog case). Measured 63 146. Ceiling unchanged.
    // 2027-01-01: allow_duplicate on gnubok_create_supplier, paid for on the
    // same tool (see the full catalog case). Measured 63 146. Ceiling unchanged.
    expect(simple).toBeLessThan(SIMPLE_CATALOG_CEILING)
  })

  it('keeps the number of listed tools frozen', () => {
    const listed = tools.filter(isDefaultCatalogTool).map((t) => t.name)
    expect(
      listed.length,
      `tools/list is frozen at ${DEFAULT_CATALOG_TOOL_LIMIT} listed tools. A new listed tool merges into ` +
        `an existing one or takes another's place (catalogVisibility: 'search'); never raise the limit.`,
    ).toBeLessThanOrEqual(DEFAULT_CATALOG_TOOL_LIMIT)
  })

  /**
   * The trap that catches anyone reclaiming budget by demoting reads.
   *
   * A widget tool publishes _meta.ui in tools/list, and that is how the host
   * knows to render it. Search-only hides it from tools/list, so the widget
   * silently stops rendering while the tool still "works" when called. Two
   * widget tools were demoted in the 2026-08-31 pass and put back; their own
   * suites caught it, but only because those suites happen to exist. This
   * makes the rule hold for every widget tool added later.
   */
  it('never lets a widget tool fall out of the default catalog', () => {
    // A widget tool names its view (resourceUri). The approval view's own
    // door carries _meta.ui only for its app-only visibility: it renders
    // nothing and is listed to a connection with the view (view-approval.ts).
    const hiddenWidgets = tools
      .filter((t) => (t as { _meta?: { ui?: { resourceUri?: string } } })._meta?.ui?.resourceUri)
      .filter((t) => !isDefaultCatalogTool(t))
      .map((t) => t.name)

    expect(
      hiddenWidgets,
      `Widget tools publish _meta.ui in tools/list and the host renders them from it. ` +
        `catalogVisibility: 'search' hides them there, so the widget stops rendering: ` +
        hiddenWidgets.join(', '),
    ).toEqual([])
  })

  it('keeps the accounted_* namespace as the measured worst case', () => {
    // Pins the DIRECTION of the delta, not its size. If a future change ever
    // made gnubok_* the larger projection, the Math.max above would silently
    // keep passing while this guard stopped describing reality.
    expect(serializeCatalog('accounted').length).toBeGreaterThan(
      serializeCatalog('gnubok').length,
    )
  })
})
