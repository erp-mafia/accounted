/**
 * /docs/api/errors content: generated from the STRUCTURED_ERRORS registry.
 *
 * The registry lives in lib/errors/structured-errors.ts; we re-import it here
 * and build a Stripe-style catalogue page where every code is anchorable
 * (the docs_url field on every error envelope points at its code's anchor on
 * this page: lib/api/v1/error-docs.ts).
 *
 * Adding a new error code in the registry automatically surfaces here on the
 * next build: no manual edits to keep in sync.
 */

import { listErrorCodes, getErrorEntry } from '@/lib/errors/structured-errors'

interface DomainGroup {
  label: string
  description: string
  /** Code prefix matchers: first match wins; codes without a match fall to 'Other'. */
  prefixes: string[]
}

const DOMAINS: DomainGroup[] = [
  { label: 'Generic', description: 'Cross-cutting codes returned by any endpoint.', prefixes: ['UNKNOWN_', 'INTERNAL_', 'VALIDATION_', 'UNAUTHORIZED', 'MFA_', 'FORBIDDEN', 'NOT_FOUND', 'CONFLICT', 'RATE_LIMITED', 'NOT_IMPLEMENTED', 'COMPANY_CONTEXT_', 'IDEMPOTENCY_', 'INSUFFICIENT_SCOPE', 'HANDLE_'] },
  { label: 'Bookkeeping engine', description: 'Errors from the journal-entry lifecycle (create, commit, reverse, correct).', prefixes: ['BOOKKEEPING_', 'JOURNAL_', 'VOUCHER_'] },
  { label: 'Periods + year-end', description: 'Fiscal period locking, year-end closing, opening balances, FX revaluation.', prefixes: ['PERIOD_', 'YEAR_END_', 'OPENING_BALANCE_', 'FX_'] },
  { label: 'Invoices', description: 'Customer invoice lifecycle: draft, send, mark paid, credit.', prefixes: ['INVOICE_', 'CREDIT_NOTE_', 'CUSTOMER_'] },
  { label: 'Supplier invoices', description: 'AP lifecycle: register, approve, mark paid, credit.', prefixes: ['SUPPLIER_INVOICE_', 'SUPPLIER_'] },
  { label: 'Transactions', description: 'Bank transaction ingest, categorisation, matching.', prefixes: ['TRANSACTION_', 'MATCH_INVOICE_', 'MATCH_SI_', 'MATCH_', 'BANK_BOOKING_', 'BANK_ANCHOR_', 'CASH_ACCOUNT_', 'BOOKING_REVIEW_'] },
  { label: 'Reports', description: 'Report generation: VAT declaration, periodisk sammanställning, SIE export, INK2.', prefixes: ['REPORT_', 'VAT_', 'PS_', 'SIE_EXPORT_', 'TAX_DECL_'] },
  { label: 'Imports', description: 'SIE import, bank file import, opening-balance import, provider migration.', prefixes: ['SIE_IMPORT_', 'BANK_FILE_', 'OPENING_BALANCE_IMPORT_', 'REGISTER_IMPORT_', 'PROVIDER_MIGRATION_'] },
  { label: 'Documents', description: 'Document upload, link, signed-URL download, retention.', prefixes: ['DOCUMENT_'] },
  { label: 'Salary + AGI', description: 'Payroll lifecycle, AGI generation, KU declarations.', prefixes: ['SALARY_', 'AGI_', 'KU_', 'EMPLOYEE_'] },
  { label: 'Company + API keys', description: 'Multi-tenant + auth lifecycle.', prefixes: ['COMPANY_', 'API_KEY_'] },
  { label: 'Provider connections', description: 'External provider OAuth, sync, consent.', prefixes: ['PROVIDER_'] },
]

function classify(code: string): string {
  for (const group of DOMAINS) {
    for (const prefix of group.prefixes) {
      if (code.startsWith(prefix)) return group.label
    }
  }
  return 'Other'
}

/**
 * A code whose registry entry words one of its reasons while a door answers
 * another with sentences of its own: the catalogue names the other too, so
 * the entry a docs_url links fits every answer with the code.
 */
const OTHER_REASONS = new Map<string, string>([
  // The archived company's answer (COMPANY_ARCHIVED_ANSWER in lib/auth/api-keys.ts).
  [
    'SERVICE_ACCOUNT_SUSPENDED',
    'Also answered while the company is archived, with a message that says so: no key of the account works while the company is archived, and restoring the sponsor\'s role does not lift it.',
  ],
])

function statusLabel(status: number): string {
  switch (status) {
    case 400: return 'Bad request'
    case 401: return 'Unauthorized'
    case 403: return 'Forbidden'
    case 404: return 'Not found'
    case 409: return 'Conflict'
    case 422: return 'Unprocessable'
    case 429: return 'Rate limited'
    case 500: return 'Server error'
    case 501: return 'Not implemented'
    default: return ''
  }
}

export function buildErrorReferenceMd(): string {
  const codes = listErrorCodes().sort()
  const grouped = new Map<string, string[]>()

  for (const code of codes) {
    const domain = classify(code)
    if (!grouped.has(domain)) grouped.set(domain, [])
    grouped.get(domain)!.push(code)
  }

  // Render groups in the order DOMAINS declares, with Other last.
  const orderedLabels = [...DOMAINS.map((d) => d.label), 'Other']

  const lines: string[] = []
  lines.push('# Errors')
  lines.push('')
  lines.push(`> Every error returned by the Accounted REST API uses a stable code from this catalogue. Codes never change once shipped: agents can pattern-match on them safely. The \`docs_url\` field on every error envelope points at the catalogue entry for that specific code.`)
  lines.push('')
  lines.push('## Envelope shape')
  lines.push('')
  lines.push('```json')
  lines.push('{')
  lines.push('  "error": {')
  lines.push('    "code": "PERIOD_LOCKED",')
  lines.push('    "message": "Den valda perioden är låst.",')
  lines.push('    "message_en": "The selected period is locked.",')
  lines.push('    "details": { "fiscal_period_id": "..." },')
  lines.push('    "recovery_hint": "Unlock via /fiscal-periods/{id}/unlock or pick an open period.",')
  lines.push('    "docs_url": "https://docs.accounted.se/errors#period_locked",')
  lines.push('    "request_id": "req_..."')
  lines.push('  }')
  lines.push('}')
  lines.push('```')
  lines.push('')
  lines.push(`The \`message\` field is Swedish (matches the dashboard); \`message_en\` is English (for agent and developer logs). \`recovery_hint\` (when present) is a one-line description of the canonical fix. \`request_id\` echoes the request for support and log correlation - note it lives inside \`error\` on failures (there is no top-level \`meta\` block on an error response, unlike the success envelope). \`docs_url\` links the code's entry on this page: \`https://docs.accounted.se/errors#<code>\`, with the code in lowercase.`)
  lines.push('')

  for (const label of orderedLabels) {
    const codes = grouped.get(label)
    if (!codes || codes.length === 0) continue
    const desc = DOMAINS.find((d) => d.label === label)?.description ?? ''

    lines.push(`## ${label}`)
    lines.push('')
    if (desc) {
      lines.push(`*${desc}*`)
      lines.push('')
    }

    for (const code of codes) {
      const entry = getErrorEntry(code)
      if (!entry) continue
      const status = entry.httpStatus
      const statusName = statusLabel(status)
      lines.push(`### ${code}`)
      lines.push('')
      lines.push(`**HTTP \`${status}\`**${statusName ? `: ${statusName}` : ''}`)
      lines.push('')
      lines.push(`${entry.message_en}`)
      lines.push('')
      if (entry.message_sv) {
        lines.push(`**Swedish:** ${entry.message_sv}`)
        lines.push('')
      }
      if (entry.remediation) {
        lines.push(`**Remediation:** ${entry.remediation.description}`)
        if (entry.remediation.tool) {
          lines.push(`Related tool: \`${entry.remediation.tool}\``)
        }
        if (entry.remediation.resource) {
          lines.push(`Related resource: \`${entry.remediation.resource}\``)
        }
        lines.push('')
      }
      const otherReason = OTHER_REASONS.get(code)
      if (otherReason) {
        lines.push(`**Other reason:** ${otherReason}`)
        lines.push('')
      }
    }
  }

  return lines.join('\n')
}
