import { useLocale, useTranslations } from 'next-intl'
import { Badge } from '@/components/ui/badge'
import { formatDate, intlDateLocale } from '@/lib/utils'
import { statusesInForce } from '@/lib/company/snapshot-statuses'
import { firmInForce } from '@/lib/company-lookup/snapshot-firm'
import { SettingsRow, SettingsRowNote } from '@/components/settings/SettingsRows'

// Read-only "Bolagsuppgifter" view of the cached TIC company profile
// (companies.tic_snapshot), rendered as flat settings rows inside the
// section's SettingsGroup. Lives in core: reads the snapshot as plain
// JSON rather than importing the TIC extension's types, so the
// core-build CI boundary (no core → @/extensions/) stays intact.
//
// The snapshot is written by the TIC /profile endpoint; shape mirrors
// TICCompanyProfile. We type only the fields we render and treat
// everything as optional/defensive since older snapshots predate some
// sections.

interface SnapshotShape {
  companyName?: string | null
  orgNumber?: string | null
  legalEntityType?: string | null
  address?: { street?: string | null; postalCode?: string | null; city?: string | null } | null
  registration?: { fTax?: boolean; vat?: boolean; payroll?: boolean } | null
  sniCodes?: { code: string; name: string }[] | null
  bankAccounts?: { type: string; accountNumber: string; bic?: string | null }[] | null
  purpose?: string | null
  employeeRange?: string | null
  /** Lens's current state, folded by the TIC extension ('ceased' when struck off). */
  activityStatus?: string | null
  financials?: {
    periodStart?: number
    periodEnd?: number
    netSalesK?: number | null
    operatingProfitK?: number | null
  } | null
  statuses?: {
    code?: string | null
    description?: string | null
    color?: 'red' | 'yellow' | 'green' | 'neutral' | string | null
    statusDate?: string | null
    isCeased?: boolean | null
  }[] | null
  fiscalYear?: { startMonthDay?: string | null; endMonthDay?: string | null } | null
  signatory?: { description: string }[] | null
  board?: {
    numberOfBoardMembers?: number | null
    numberOfDeputyBoardMembers?: number | null
  } | null
  representatives?: {
    name?: string | null
    positionType?: string | null
    positionStart?: string | null
  }[] | null
  /** Keys whose detail call failed: empty there means "could not ask" (TICCompanyProfile). */
  incompleteSections?: string[] | null
}

// Clean Bolagsverket signatory text: the source carries ">" list markers
// and collapses several rules onto one line. Strip the markers, normalise
// whitespace, and split run-on "Firman tecknas …" clauses onto their own
// lines so each rule reads as a sentence.
function cleanSignatory(raw: string | null | undefined): string[] {
  // The snapshot is unvalidated registry JSON: `description` is declared
  // required inside an interface whose every other field is optional, so a
  // signatory row without one would throw here and blank the settings panel.
  if (!raw) return []
  const normalised = raw
    .replace(/>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  // Each firmateckningsregel starts with "Firman tecknas". Split on the
  // boundary before subsequent occurrences so they stack vertically.
  return normalised
    .split(/(?=Firman tecknas)/g)
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
}

export function CompanyProfileView({ snapshot }: { snapshot: SnapshotShape | null }) {
  const t = useTranslations('settings_company')
  const numberLocale = intlDateLocale(useLocale())
  if (!snapshot) {
    // Dynamic status (nothing fetched yet): stays visible as a quiet line.
    // Nothing fetches it on its own; the Hämta row below does.
    return (
      <p className="border-b-hairline px-1 py-3 text-sm text-muted-foreground">
        {t('profile_empty')}
      </p>
    )
  }

  const entityLabel =
    snapshot.legalEntityType === 'AB'
      ? t('profile_entity_ab')
      : snapshot.legalEntityType === 'EF'
        ? t('profile_entity_ef')
        : snapshot.legalEntityType ?? null

  const reg = snapshot.registration
  const regBadges = [
    reg?.fTax ? t('profile_reg_f_tax') : null,
    reg?.vat ? t('profile_reg_vat') : null,
    reg?.payroll ? t('profile_reg_employer') : null,
  ].filter(Boolean) as string[]

  const fyLabel =
    snapshot.fiscalYear?.startMonthDay && snapshot.fiscalYear?.endMonthDay
      ? t('profile_fiscal_year_range', { start: snapshot.fiscalYear.startMonthDay, end: snapshot.fiscalYear.endMonthDay })
      : null

  // The dated statuses that still describe the firm: a strike-off the firm
  // has restarted past is history, not its status (lib/company/snapshot-statuses).
  // Plain text, no colour: per the design system, semantic colour is
  // data-only and never chrome.
  const datedStatuses = statusesInForce(snapshot)

  // Without the former firm name, business and innehavare of a sole trader struck off
  // at Bolagsverket, also in a snapshot stored before (lib/company-lookup/snapshot-firm).
  const firm = firmInForce(snapshot)

  // Flatten every signatory row, clean ">" markers, split run-on
  // clauses, and dedupe: the source repeats "Firman tecknas av
  // styrelsen" across rows.
  const signatoryRules = Array.from(
    new Set(
      (snapshot.signatory ?? []).flatMap((s) => cleanSignatory(s.description)),
    ),
  )

  return (
    <>
      <SettingsRow label={t('profile_row_company')}>
        {firm.name ? (
          <span className="text-foreground">{firm.name}</span>
        ) : (
          <span className="text-muted-foreground">{t('profile_no_registered_name')}</span>
        )}
        {(snapshot.orgNumber || entityLabel) && (
          <SettingsRowNote className="tabular-nums">
            {[snapshot.orgNumber, entityLabel].filter(Boolean).join(' · ')}
          </SettingsRowNote>
        )}
      </SettingsRow>

      {snapshot.address && (
        <SettingsRow label={t('profile_row_address')}>
          <span className="text-muted-foreground">
            {[
              snapshot.address.street,
              [snapshot.address.postalCode, snapshot.address.city].filter(Boolean).join(' '),
            ]
              .filter(Boolean)
              .join(', ')}
          </span>
        </SettingsRow>
      )}

      {regBadges.length > 0 && (
        <SettingsRow label={t('profile_row_registered_for')}>
          {regBadges.map((b) => (
            <Badge key={b} variant="secondary" className="font-normal">{b}</Badge>
          ))}
        </SettingsRow>
      )}

      {Array.isArray(snapshot.sniCodes) && snapshot.sniCodes.length > 0 && (
        <SettingsRow label={t('profile_row_sni')} align="baseline">
          <ul className="w-full space-y-1">
            {snapshot.sniCodes.map((s) => (
              <li key={s.code} className="text-sm tabular-nums">
                <span className="text-foreground">{s.code}</span>{' '}
                <span className="text-muted-foreground">{s.name}</span>
              </li>
            ))}
          </ul>
        </SettingsRow>
      )}

      {Array.isArray(snapshot.bankAccounts) && snapshot.bankAccounts.length > 0 && (
        <SettingsRow label={t('profile_row_bank')} align="baseline">
          {/* Registry read-out, not a setting: without the note this row makes
              the bankgiro look configured while payment files and invoices
              read the bank accounts under Fakturor. */}
          <div className="w-full space-y-1">
            <ul className="space-y-1">
              {snapshot.bankAccounts.map((b, i) => (
                <li key={`${b.type}-${b.accountNumber}-${i}`} className="text-sm tabular-nums">
                  <span className="text-muted-foreground">{b.type}:</span>{' '}
                  <span className="text-foreground">{b.accountNumber}</span>
                </li>
              ))}
            </ul>
            <SettingsRowNote className="block">{t('profile_bank_note')}</SettingsRowNote>
          </div>
        </SettingsRow>
      )}

      {firm.purpose && (
        <SettingsRow label={t('profile_row_business')} align="baseline">
          <p className="text-sm leading-6 text-muted-foreground">{firm.purpose}</p>
        </SettingsRow>
      )}

      {/* The registry's size class, shown only when the snapshot holds one.
          A snapshot without it (one written from the signup lookup, or a
          registry that reports none) knows nothing about headcount, so it
          must not read as "no employees" next to a filled payroll. */}
      {snapshot.employeeRange && (
        <SettingsRow label={t('profile_row_employees')}>
          <span className="text-muted-foreground">{snapshot.employeeRange}</span>
        </SettingsRow>
      )}

      <SettingsRow label={t('profile_row_latest_accounts')}>
        {snapshot.financials ? (
          <>
            <span>
              <span className="text-muted-foreground">{t('profile_net_sales')} </span>
              <span className="tabular-nums">
                {snapshot.financials.netSalesK != null
                  ? t('profile_thousands', { amount: snapshot.financials.netSalesK.toLocaleString(numberLocale) })
                  : '-'}
              </span>
            </span>
            <span>
              <span className="text-muted-foreground">{t('profile_operating_profit')} </span>
              <span className="tabular-nums">
                {snapshot.financials.operatingProfitK != null
                  ? t('profile_thousands', { amount: snapshot.financials.operatingProfitK.toLocaleString(numberLocale) })
                  : '-'}
              </span>
            </span>
          </>
        ) : (
          <span className="text-muted-foreground">{t('profile_no_financials')}</span>
        )}
      </SettingsRow>

      {datedStatuses.length > 0 && (
        <SettingsRow label={t('profile_row_status')} align="baseline">
          <dl className="w-full space-y-1">
            {datedStatuses.map((s, i) => (
              <div key={`${s.code}-${i}`} className="flex items-center justify-between gap-3 text-sm">
                <dt className={s.isCeased ? 'text-destructive' : 'text-foreground'}>
                  {s.description ?? s.code ?? '-'}
                </dt>
                <dd className="text-xs text-muted-foreground tabular-nums">
                  {formatDate(s.statusDate!)}
                </dd>
              </div>
            ))}
          </dl>
        </SettingsRow>
      )}

      {fyLabel && (
        <SettingsRow label={t('profile_row_fiscal_year')}>
          <span className="tabular-nums text-muted-foreground">{t('profile_fiscal_year_current', { range: fyLabel })}</span>
        </SettingsRow>
      )}

      {signatoryRules.length > 0 && (
        <SettingsRow label={t('profile_row_signatory')} align="baseline">
          <ul className="w-full space-y-1">
            {signatoryRules.map((rule, i) => (
              <li key={i} className="text-sm leading-6 text-muted-foreground">
                {rule}
              </li>
            ))}
          </ul>
        </SettingsRow>
      )}

      {firm.representatives.length > 0 && (
        <SettingsRow label={t('profile_row_representatives')} align="baseline">
          <div className="w-full">
            {snapshot.board && (
              <p className="mb-2 text-xs text-muted-foreground">
                {[
                  snapshot.board.numberOfBoardMembers != null
                    ? t('profile_board_members', { count: snapshot.board.numberOfBoardMembers })
                    : null,
                  snapshot.board.numberOfDeputyBoardMembers != null
                    ? t('profile_board_deputies', { count: snapshot.board.numberOfDeputyBoardMembers })
                    : null,
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </p>
            )}
            <ul className="space-y-1">
              {firm.representatives.map((r, i) => (
                <li key={`${r.name}-${i}`} className="flex items-center justify-between gap-3 text-sm">
                  <span className="text-foreground">{r.name ?? '-'}</span>
                  <span className="text-right text-xs text-muted-foreground">
                    {[r.positionType, r.positionStart ? formatDate(r.positionStart) : null]
                      .filter(Boolean)
                      .join(' · ')}
                  </span>
                </li>
              ))}
            </ul>
          </div>
        </SettingsRow>
      )}
    </>
  )
}
