'use client'

import { useLocale, useTranslations } from 'next-intl'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import { useRef, useState, useSyncExternalStore } from 'react'
import {
  ArrowUpRightIcon,
  BuildingOfficeIcon,
  CommandLineIcon,
  DevicePhoneMobileIcon,
  KeyIcon,
} from '@/components/icons'
import { useToast } from '@/components/ui/use-toast'
import { Button } from '@/components/ui/button'
import { LoadError } from '@/components/ui/empty-state'
import { useViewerLock } from '@/components/ui/viewer-lock'
import { Badge } from '@/components/ui/badge'
import { AttnLine } from '@/components/ui/attn-line'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/info-tooltip'
import { DestructiveConfirmDialog, useDestructiveConfirm } from '@/components/ui/destructive-confirm-dialog'
import { SettingsGroup, SettingsSeg } from '@/components/settings/SettingsRows'
import { SettingsListSkeleton } from '@/components/settings/SettingsLoadingSkeleton'
import {
  CLAUDE_CONNECTORS_HOME,
  CONNECT_TARGETS,
  ConnectClientDialog,
  useConnectTargetName,
  type ConnectTarget,
} from '@/components/settings/ConnectClientDialog'
import type { ApiKeyRow } from '@/components/settings/useApiKeys'
import type { PickerCompany } from '@/components/settings/CompanyPickerList'
import { KeyCompaniesDialog } from '@/components/settings/KeyCompaniesDialog'
import { KeyLimitDialog, keyLimitOf } from '@/components/settings/KeyLimitDialog'
import { useCompanyOptional } from '@/contexts/CompanyContext'
import { grantedScopeGroups, groupLabelKey, missingScopeGroups, scopeCoverage, scopeLabelKey, scopeVerb } from '@/components/settings/scope-labels'
import { AI_CLIENTS } from '@/lib/onboarding/ai-clients'
import { claudeConnectorLink } from '@/lib/onboarding/checklist'
import { getBranding } from '@/lib/branding/service'
import type { ApiKeyScope } from '@/lib/auth/scope-catalog'
import { STALE_AFTER_DAYS, connectionKind, isStaleConnection, sharedNames, type ConnectionKind } from '@/lib/settings/mcp-connections'
import { cn, formatCurrency, formatDateLong } from '@/lib/utils'

const branding = getBranding()

// The origin never changes while the page is open: nothing to subscribe to.
const noopSubscribe = () => () => {}
const clientOrigin = () => window.location.origin
const serverOrigin = () => ''

const LOGO: Partial<Record<ConnectionKind | ConnectTarget, string>> = {
  claude: AI_CLIENTS.find((c) => c.id === 'claude')?.logo,
  chatgpt: AI_CLIENTS.find((c) => c.id === 'chatgpt')?.logo,
  grok: AI_CLIENTS.find((c) => c.id === 'grok')?.logo,
  // Claude Code carries Anthropic's Claude mark; it is the same product family.
  'claude-code': AI_CLIENTS.find((c) => c.id === 'claude')?.logo,
  // Copilot Studio carries Microsoft's Copilot mark.
  copilot: '/logos/copilot.webp',
}

/**
 * Single-colour brand marks drawn in currentColor, so they follow the theme
 * (a black <img> would vanish in dark mode). Path data from simple-icons
 * 16.32.0, CC0-1.0: Cursor's and Google Gemini's marks, and the Model Context
 * Protocol mark for a generic MCP client.
 */
function CursorMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" className={className}>
      <path d="M11.503.131 1.891 5.678a.84.84 0 0 0-.42.726v11.188c0 .3.162.575.42.724l9.609 5.55a1 1 0 0 0 .998 0l9.61-5.55a.84.84 0 0 0 .42-.724V6.404a.84.84 0 0 0-.42-.726L12.497.131a1.01 1.01 0 0 0-.996 0M2.657 6.338h18.55c.263 0 .43.287.297.515L12.23 22.918c-.062.107-.229.064-.229-.06V12.335a.59.59 0 0 0-.295-.51l-9.11-5.257c-.109-.063-.064-.23.061-.23" />
    </svg>
  )
}

function GeminiMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" className={className}>
      <path d="M11.04 19.32Q12 21.51 12 24q0-2.49.93-4.68.96-2.19 2.58-3.81t3.81-2.55Q21.51 12 24 12q-2.49 0-4.68-.93a12.3 12.3 0 0 1-3.81-2.58 12.3 12.3 0 0 1-2.58-3.81Q12 2.49 12 0q0 2.49-.96 4.68-.93 2.19-2.55 3.81a12.3 12.3 0 0 1-3.81 2.58Q2.49 12 0 12q2.49 0 4.68.96 2.19.93 3.81 2.55t2.55 3.81" />
    </svg>
  )
}

function McpMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" className={className}>
      <path d="M13.85 0a4.16 4.16 0 0 0-2.95 1.217L1.456 10.66a.835.835 0 0 0 0 1.18.835.835 0 0 0 1.18 0l9.442-9.442a2.49 2.49 0 0 1 3.541 0 2.49 2.49 0 0 1 0 3.541L8.59 12.97l-.1.1a.835.835 0 0 0 0 1.18.835.835 0 0 0 1.18 0l.1-.098 7.03-7.034a2.49 2.49 0 0 1 3.542 0l.049.05a2.49 2.49 0 0 1 0 3.54l-8.54 8.54a1.96 1.96 0 0 0 0 2.755l1.753 1.753a.835.835 0 0 0 1.18 0 .835.835 0 0 0 0-1.18l-1.753-1.753a.266.266 0 0 1 0-.394l8.54-8.54a4.185 4.185 0 0 0 0-5.9l-.05-.05a4.16 4.16 0 0 0-2.95-1.218c-.2 0-.401.02-.6.048a4.17 4.17 0 0 0-1.17-3.552A4.16 4.16 0 0 0 13.85 0m0 3.333a.84.84 0 0 0-.59.245L6.275 10.56a4.186 4.186 0 0 0 0 5.902 4.186 4.186 0 0 0 5.902 0L19.16 9.48a.835.835 0 0 0 0-1.18.835.835 0 0 0-1.18 0l-6.985 6.984a2.49 2.49 0 0 1-3.54 0 2.49 2.49 0 0 1 0-3.54l6.983-6.985a.835.835 0 0 0 0-1.18.84.84 0 0 0-.59-.245" />
    </svg>
  )
}

const ICON = {
  local: CommandLineIcon,
  app: DevicePhoneMobileIcon,
  cursor: CursorMark,
  gemini: GeminiMark,
  mcp: McpMark,
  other: McpMark,
  key: KeyIcon,
} as const

/** A client's mark in a round well: the logo where we ship one, else an icon. */
function ClientMark({ kind, size = 'md' }: { kind: ConnectionKind | ConnectTarget; size?: 'md' | 'lg' }) {
  const logo = LOGO[kind]
  const Icon = ICON[kind as keyof typeof ICON] ?? McpMark
  return (
    <span
      aria-hidden
      className={cn(
        'inline-grid shrink-0 place-items-center rounded-full border border-border bg-background',
        size === 'lg' ? 'h-8 w-8' : 'h-6 w-6',
      )}
    >
      {logo ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={logo} alt="" className={size === 'lg' ? 'h-4 w-4' : 'h-3.5 w-3.5'} />
      ) : (
        <Icon className={cn(kind === 'local' || kind === 'app' || kind === 'key' ? 'text-muted-foreground' : 'text-foreground', size === 'lg' ? 'h-4 w-4' : 'h-3.5 w-3.5')} />
      )}
    </span>
  )
}

/**
 * What a connection may do, behind its "5/37 behörigheter": each group it
 * holds scopes in with the verbs ("Fakturor: läs, skriv"), then what it lacks
 * in the same form, then how to change them. The missing list is how a key
 * made before a scope existed shows that it has fallen behind the catalogue.
 * A key's scopes are fixed at creation (PATCH /api/settings/api-keys/[id]
 * does not take them, so the separation-of-duties check that runs on POST
 * cannot be bypassed): other permissions mean a new key or a new sign-in.
 * With every scope, or none, the summary already says it all and only the
 * hint remains. Exported for its render test.
 */
export function PermissionDetail({ scopes, source }: { scopes: readonly string[]; source?: ApiKeyRow['source'] }) {
  const t = useTranslations('settings_api_keys')
  const locale = useLocale()
  const missing = missingScopeGroups(scopes)
  const { held } = scopeCoverage(scopes)
  const partial = held > 0 && missing.length > 0
  const verbs = (list: readonly ApiKeyScope[]) =>
    list.map((scope) => scopeVerb(t(scopeLabelKey(scope))).toLocaleLowerCase(locale)).join(', ')
  const groups = partial ? grantedScopeGroups(scopes) : []
  return (
    <div className="space-y-2">
      {groups.length > 0 && (
        <ul className="space-y-1">
          {groups.map(({ group, scopes: granted }) => (
            <li key={group.domain}>
              {t(groupLabelKey(group))}
              <span className="text-muted-foreground">
                {': '}
                {verbs(granted)}
              </span>
            </li>
          ))}
        </ul>
      )}
      {partial && (
        <div className="space-y-1">
          <p className="font-medium">{t('permissions_missing')}</p>
          <ul className="space-y-1">
            {missing.map(({ group, scopes: lacking }) => (
              <li key={group.domain}>
                {t(groupLabelKey(group))}
                <span className="text-muted-foreground">
                  {': '}
                  {verbs(lacking)}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
      <p className="text-xs text-muted-foreground">
        {t(source === 'signin' ? 'permissions_change_signin' : 'permissions_change_key')}
      </p>
    </div>
  )
}

/**
 * Scrolls a tooltip's overflowing detail with the keys pressed on its
 * trigger. The focus has to stay on the trigger (Radix closes a tooltip
 * when its trigger loses focus, and nothing inside one can take it), so
 * without this a keyboard user could not reach the part of a long detail
 * below the screen's edge. Arrows move a line, Page Up and Down a screenful,
 * Home and End to either end. Returns whether the key went to the detail:
 * a detail that fits, or any other key, leaves the key to the page.
 * Exported for its test.
 */
export function scrollDetailByKey(
  detail: Pick<HTMLElement, 'scrollTop' | 'scrollHeight' | 'clientHeight'> | null,
  key: string,
): boolean {
  if (!detail || detail.scrollHeight <= detail.clientHeight) return false
  const line = 40
  const page = Math.max(line, detail.clientHeight - line)
  const end = detail.scrollHeight - detail.clientHeight
  const to: Record<string, number> = {
    ArrowDown: detail.scrollTop + line,
    ArrowUp: detail.scrollTop - line,
    PageDown: detail.scrollTop + page,
    PageUp: detail.scrollTop - page,
    Home: 0,
    End: end,
  }
  if (!(key in to)) return false
  detail.scrollTop = Math.min(end, Math.max(0, to[key]))
  return true
}

/**
 * A connection row's permission count out of the catalogue's ("36/37
 * behörigheter"), with PermissionDetail in a tooltip. The count alone did
 * not say which permissions a key has, nor that new ones exist that it
 * lacks. Focusable, so the tooltip opens from the keyboard too (Radix opens
 * it on focus), and its keys scroll a detail taller than the room below.
 */
function PermissionSummary({ scopes, source }: { scopes: readonly string[]; source?: ApiKeyRow['source'] }) {
  const t = useTranslations('settings_api_keys')
  const detailRef = useRef<HTMLDivElement>(null)
  const { held, total } = scopeCoverage(scopes)
  const summary =
    held === total
      ? t('all_permissions')
      : held === 0
        ? t('no_permissions')
        : t('permissions_count', { count: held, total })
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span
          tabIndex={0}
          onKeyDown={(event) => {
            if (scrollDetailByKey(detailRef.current, event.key)) event.preventDefault()
          }}
          // The span truncates itself (not its column), so the column does
          // not clip the focus ring.
          className="inline-block max-w-full cursor-help truncate rounded-sm align-top underline decoration-dotted decoration-foreground/25 underline-offset-4 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          {summary}
        </span>
      </TooltipTrigger>
      {/* With what a key lacks listed too, a narrow key's detail runs past a
          short screen: it scrolls inside the room the screen has, by pointer
          or by the trigger's keys. */}
      <TooltipContent ref={detailRef} side="bottom" align="start" className="max-h-[var(--radix-tooltip-content-available-height)] max-w-xs overflow-y-auto">
        <PermissionDetail scopes={scopes} source={source} />
      </TooltipContent>
    </Tooltip>
  )
}

/**
 * Settings → API & MCP, the part a non-developer uses: what is connected to
 * the books, and how to connect one more. Connections are the company's live
 * API keys (from the byrå cockpit: the person's own, across every client):
 * sign-ins from the MCP OAuth flow (one per client sign-in) and
 * keys made by hand under Utvecklare. With nothing connected, Claude is the
 * hero: it is the path for nearly everyone and the only one-click link.
 *
 * Several rows can carry one name (two sign-ins from Claude are both
 * "Claude"). Such a row also says, as quiet text after its name and badges,
 * since when it has been connected ("sedan 4 jan. 2026"): the date is what
 * tells two such rows apart, so the text is short enough to be shown whole
 * (SHARED_NAME_TEXT_BUDGET) and, where the row is short of room, the name of
 * a hand-made key and the badges give way before it. Whose the row is stays
 * where it was: a colleague's row names its owner in its badge, and the
 * viewer's own row says in the text's title that they connected it. A row
 * whose name no other row carries shows nothing more.
 */
export function McpConnectionsPanel({
  keys,
  companies = [],
  isLoading,
  loadFailed = false,
  onRetry,
  onRevoke,
  onKeysChanged,
  onKeyRotated,
}: {
  keys: ApiKeyRow[]
  /** The caller's companies (useApiKeys): with two or more, each row shows and edits its company reach. */
  companies?: PickerCompany[]
  isLoading: boolean
  /** The keys could not be read: what is connected is unknown. */
  loadFailed?: boolean
  onRetry?: () => void
  onRevoke: (id: string, toastTitle: string) => Promise<void>
  onKeyRotated?: (secret: string) => void
  /** Re-read the keys after a row's companies were edited. */
  onKeysChanged?: () => void
}) {
  const t = useTranslations('settings_api_keys')
  const locale = useLocale()
  const { toast } = useToast()
  const { canWrite, lockedTitle } = useViewerLock()
  const targetName = useConnectTargetName()
  const { dialogProps, confirm } = useDestructiveConfirm()
  const [target, setTarget] = useState<ConnectTarget | null>(null)
  const [dialogSet, setDialogSet] = useState<'claude_signin' | 'claude_team' | undefined>(undefined)
  // Which Claude the viewer is on, once they say so; until then it is guessed below.
  const [claudePlan, setClaudePlan] = useState<'personal' | 'team' | null>(null)
  const [rotatingId, setRotatingId] = useState<string | null>(null)
  const [editingCompanies, setEditingCompanies] = useState<ApiKeyRow | null>(null)
  const [editingLimit, setEditingLimit] = useState<ApiKeyRow | null>(null)
  // A key's amount limit is set by an owner or admin of its company (the
  // api_keys update policy), so a plain member is not offered it. That is the
  // open company for every row but the caller's own key made in another
  // company; there, and without a company context, the route decides and
  // the dialog says why it refused.
  const role = useCompanyOptional()?.role ?? null
  const canSetLimit = role === null || role === 'owner' || role === 'admin'
  // Only meaningful for a multi-company user: "Alla företag" on a
  // single-company account would be noise.
  const hasCompanyPicker = companies.length >= 2

  // This panel is server-rendered before it hydrates, and window.location has
  // no server equivalent. Reading the origin at render time therefore yields a
  // relative URL in the first paint, and a click on the install link in that
  // window would hand claude.ai a connectorUrl it cannot resolve. Resolve the
  // origin after mount and withhold the link's href until it is known.
  const origin = useSyncExternalStore(noopSubscribe, clientOrigin, serverOrigin)

  const now = new Date()
  const stale = keys.filter((k) => isStaleConnection(k, now))
  // A company admin also sees the other members' keys (api_keys_select), but
  // a colleague's Claude is not the viewer's: every person signs in on their
  // own. The Claude hero therefore stays up until the viewer has a connection
  // of their own, and a colleague's row says whose it is. Rows without is_own
  // count as the viewer's.
  const hasOwnConnection = keys.some((k) => k.is_own !== false)
  const isColleagues = (key: ApiKeyRow) => key.is_own === false && !key.service_account
  // A colleague already on Claude almost always means a Claude Team or
  // Enterprise organisation where the owner added the connector: there the
  // viewer clicks Connect on it instead of adding a second one (only owners
  // can add custom connectors on those plans).
  const colleagueClaude = keys.find((k) => isColleagues(k) && connectionKind(k) === 'claude')
  const colleagueOnClaude = colleagueClaude !== undefined
  const plan = claudePlan ?? (colleagueOnClaude ? 'team' : 'personal')

  function openDialog(next: ConnectTarget, set?: 'claude_signin' | 'claude_team') {
    setDialogSet(set ?? (next === 'claude' && colleagueOnClaude ? 'claude_team' : undefined))
    setTarget(next)
  }

  function rowName(key: ApiKeyRow): string {
    const kind = connectionKind(key)
    if (kind === 'key') return key.name
    if (kind === 'claude' || kind === 'chatgpt' || kind === 'grok' || kind === 'gemini' || kind === 'copilot') return targetName(kind)
    if (kind === 'partner') return key.client_label ?? t('kind_partner')
    return t(`kind_${kind}`)
  }

  // The names more than one row is shown with: those rows cannot be told apart by the name.
  const shared = sharedNames(keys.map(rowName))

  // Which columns a connection row shows, from the list's own width, not the
  // viewport's: the settings content shares the screen with the nav and a
  // docked assistant, and at a viewport breakpoint the columns left the name
  // no room, so it ran into the column beside it. A column shows from the
  // width at which its cap, the columns shown before it and the parts every
  // row has (238px: padding 8, mark 24, the name's margin 12, last used
  // 12 + 78, the action column 12 + 92) still leave the name 212px: "MCP-klient",
  // its quiet text (SHARED_NAME_TEXT_BUDGET) and a badge squeezed to its
  // padding. Caps with their 12px margin: limit 148, companies 156,
  // permissions 124, sign-in or key prefix 140. The least telling go first:
  // with the company control the sign-in column never shows in settings (at
  // most 880px wide); without it, its room goes to the columns after it.
  // Below 450px no column is left to give way and the name has what remains.
  const columnAt = hasCompanyPicker
    ? { limit: '@min-[600px]:inline-flex', companies: '@min-[760px]:inline-flex', perms: '@min-[880px]:block', via: '@min-[1020px]:block' }
    : { limit: '@min-[600px]:inline-flex', companies: '', perms: '@min-[730px]:block', via: '@min-[870px]:block' }

  async function disconnect(key: ApiKeyRow) {
    const isSignin = key.source === 'signin'
    const name = rowName(key)
    const ok = await confirm(
      isSignin
        ? {
            title: t('disconnect_dialog_title', { name }),
            description: isColleagues(key)
              ? t('disconnect_dialog_description_colleague', { name, owner: key.owner_name ?? t('colleague_fallback') })
              : t('disconnect_dialog_description', { name }),
            confirmLabel: t('disconnect_confirm'),
          }
        : {
            title: t('revoke_dialog_title'),
            description: t('revoke_dialog_description', { name }),
            confirmLabel: t('revoke_confirm'),
          },
    )
    if (!ok) return
    await onRevoke(key.id, isSignin ? t('toast_disconnected', { name }) : t('toast_revoked'))
  }

  async function rotate(key: ApiKeyRow) {
    if (!onKeyRotated || rotatingId) return
    // The rotation runs inside the confirm: a refusal stays in the dialog's footer
    // (design.md convention 17), and the dialog closes only once the new secret is in hand.
    const rotated: { secret?: string } = {}
    const ok = await confirm(
      {
        title: t('rotate_dialog_title'),
        description: t('rotate_dialog_description', { name: rowName(key) }),
        confirmLabel: t('rotate_confirm'),
      },
      async () => {
        setRotatingId(key.id)
        try {
          const response = await fetch(`/api/settings/api-keys/${key.id}/rotate`, { method: 'POST' })
          const body = await response.json().catch(() => null)
          if (response.status >= 500) {
            // A gateway (502/504) can answer after the rotation committed: the
            // outcome is unknown, so re-read the list and never claim failure.
            onKeysChanged?.()
            return t('toast_rotate_unconfirmed')
          }
          if (!response.ok) {
            return getErrorMessage(body, { statusCode: response.status, locale: locale === 'en' ? 'en' : 'sv', fallback: t('toast_rotate_failed') })
          }
          if (typeof body?.data?.key !== 'string') {
            // Rotated, but the answer was unreadable: the old key is revoked and
            // the new secret lost. Re-read the list so the replacement shows.
            onKeysChanged?.()
            return t('toast_rotate_unconfirmed')
          }
          rotated.secret = body.data.key
        } catch {
          // No answer came back (offline, aborted, a lost response): the
          // rotation may have committed. Re-read the list and say so; the old
          // key is not assumed unchanged.
          onKeysChanged?.()
          return t('toast_rotate_unconfirmed')
        } finally {
          setRotatingId(null)
        }
      },
    )
    if (!ok || rotated.secret === undefined) return
    onKeyRotated(rotated.secret)
    toast({ title: t('toast_rotated') })
  }

  const tiles = (exclude?: ConnectTarget) => (
    <div className="grid grid-cols-2 gap-2 pt-3 sm:grid-cols-3">
      {CONNECT_TARGETS.filter((c) => c !== exclude).map((c) => (
        <button
          key={c}
          type="button"
          onClick={() => openDialog(c)}
          className="flex min-h-[60px] items-center gap-3 rounded-lg p-3 text-left transition-colors duration-150 hover:bg-secondary/60 bg-control shadow-raised"
        >
          <ClientMark kind={c} size="lg" />
          <span className="min-w-0">
            <span className="block truncate text-[13px] font-medium">{targetName(c)}</span>
            <span className="block truncate text-xs text-muted-foreground">{t(`tile_${c.replace('-', '_')}_sub`)}</span>
          </span>
        </button>
      ))}
    </div>
  )

  // The confirm dialog renders in every branch: an unconfirmed rotation re-reads
  // the list, and when that read fails the dialog's explanation must stay up.
  if (isLoading) return (
    <>
      <SettingsListSkeleton rows={3} />
      <DestructiveConfirmDialog {...dialogProps} />
    </>
  )

  // Unknown is not "nothing connected": the hero and the tiles would invite a
  // user who is already connected to add a second connection.
  if (loadFailed) {
    return (
      <SettingsGroup>
        <LoadError title={t('connections_load_failed')} onRetry={() => onRetry?.()} />
        <DestructiveConfirmDialog {...dialogProps} />
      </SettingsGroup>
    )
  }

  return (
    <>
      {!hasOwnConnection && (
        <SettingsGroup>
          <div className="grid gap-6 rounded-lg p-6 md:grid-cols-[minmax(0,1fr)_auto] md:items-center md:gap-8 bg-control shadow-raised">
            <div className="min-w-0">
              <div className="mb-3 flex items-center gap-3">
                <ClientMark kind="claude" size="lg" />
                <h3 className="text-xl">{t(colleagueOnClaude ? 'hero_title_own' : 'hero_title')}</h3>
              </div>
              {/* Above the text: the plans' texts differ in length, and the choice moved under the pointer. */}
              <div>
                <SettingsSeg
                  aria-label={t('hero_plan_aria')}
                  value={plan}
                  onChange={setClaudePlan}
                  options={[
                    { value: 'personal', label: t('hero_plan_personal') },
                    { value: 'team', label: t('hero_plan_team') },
                  ]}
                />
              </div>
              <p className="mt-4 max-w-prose text-[13px] text-muted-foreground">
                {plan === 'personal'
                  ? t('hero_body')
                  : colleagueClaude?.owner_name
                    ? t('hero_body_team_colleague_named', { appName: branding.appName, owner: colleagueClaude.owner_name })
                    : t(colleagueOnClaude ? 'hero_body_team_colleague' : 'hero_body_team', { appName: branding.appName })}
              </p>
              <ol className="mt-4 space-y-2">
                {[1, 2, 3].map((n) => {
                  const set = plan === 'team' ? 'claude_team' : 'claude_signin'
                  return (
                    <li key={n} className="grid grid-cols-[20px_minmax(0,1fr)] items-baseline gap-3 text-[13px]">
                      <span className="inline-grid h-5 w-5 place-items-center rounded-full border border-border text-xs tabular-nums text-muted-foreground">
                        {n}
                      </span>
                      <span>
                        {t(`steps_${set}_${n}`, { appName: branding.appName })}
                        <span className="text-muted-foreground">
                          {' · '}
                          {t(`steps_${set}_${n}_note`, { appName: branding.appName })}
                        </span>
                      </span>
                    </li>
                  )
                })}
              </ol>
            </div>
            <div className="flex flex-col items-start gap-3">
              {plan === 'team' ? (
                <>
                  <Button asChild size="lg">
                    <a href={CLAUDE_CONNECTORS_HOME} target="_blank" rel="noopener noreferrer">
                      {t('connect_open', { name: targetName('claude') })}
                      <ArrowUpRightIcon className="ml-1.5 h-4 w-4" />
                    </a>
                  </Button>
                  {/* The owner still needs the Add link: only they can put the
                      connector into the organisation in the first place. */}
                  <a
                    href={origin ? claudeConnectorLink({ origin, appName: branding.appName }) : undefined}
                    aria-disabled={!origin}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-xs text-muted-foreground underline-offset-[3px] transition-colors duration-150 hover:text-foreground hover:underline"
                  >
                    {t('hero_team_owner_link', { appName: branding.appName })}
                  </a>
                </>
              ) : (
                <>
                  <Button asChild size="lg">
                    <a
                      href={origin ? claudeConnectorLink({ origin, appName: branding.appName }) : undefined}
                      aria-disabled={!origin}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      {t('connect_to_claude')}
                      <ArrowUpRightIcon className="ml-1.5 h-4 w-4" />
                    </a>
                  </Button>
                  <button
                    type="button"
                    onClick={() => openDialog('claude', 'claude_signin')}
                    className="text-xs text-muted-foreground underline-offset-[3px] transition-colors duration-150 hover:text-foreground hover:underline"
                  >
                    {t('hero_manual')}
                  </button>
                </>
              )}
              {/* The step-by-step guide is canonical on the docs site, in one
                  language per URL. Root-relative so the /docs/api/* 308 in
                  next.config.ts forwards to docs.accounted.se (issue #2133). */}
              <a
                href={locale === 'sv' ? '/docs/api/anslut-claude' : '/docs/api/connect-claude'}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 text-xs text-muted-foreground underline-offset-[3px] transition-colors duration-150 hover:text-foreground hover:underline"
              >
                {t('full_guide_link')}
                <ArrowUpRightIcon className="h-3 w-3" />
              </a>
            </div>
          </div>
        </SettingsGroup>
      )}
      {keys.length > 0 && (
        <SettingsGroup wide label={t('connections_title')}>
          {/* One grid for the whole list, each row a subgrid of it, so a
              column lines up down the list whichever cells a row has (a
              colleague's key has no company control). A column is as wide
              as its widest cell, up to its cap; the name takes the rest. */}
          <ul className="@container grid grid-cols-[auto_minmax(0,1fr)_auto_auto_auto_auto_auto_auto] pt-2">
            {keys.map((key) => {
              const kind = connectionKind(key)
              const limit = keyLimitOf(key)
              // A name another row carries too: the row also says since when (from created_at).
              const since = shared.has(rowName(key)) ? t('shared_name_since', { date: formatDateLong(key.created_at, locale) }) : null
              // Beside that text, what can be cut gives way first: the text holds the date.
              const yields = since ? 'shrink-[100]' : 'shrink'
              const companiesLabel = [
                key.company_ids && key.company_ids.length > 0
                  ? t('companies_some', { selected: key.company_ids.length, total: companies.length })
                  : t('companies_all'),
                key.read_only_company_ids && key.read_only_company_ids.length > 0
                  ? t('companies_read_only', { count: key.read_only_company_ids.length })
                  : null,
              ]
                .filter((part): part is string => part !== null)
                .join(' · ')
              const limitLabel = limit === null ? t('limit_none') : t('limit_some', { amount: formatCurrency(limit) })
              return (
                <li key={key.id} className="col-span-full grid grid-cols-subgrid items-center border-b-hairline px-1 py-2">
                  <span className="col-start-1 inline-grid">
                    <ClientMark kind={kind} />
                  </span>
                  {/* overflow-hidden: however narrow, the name never paints over the next column. */}
                  <span className="col-start-2 ml-3 flex min-w-0 items-center gap-2 overflow-hidden text-[13px]">
                    {/* A client's name is a word or two and must stay whole; a
                        hand-made key's name and a partner's (up to 80
                        characters) can be long and truncate, a partner's with
                        the whole name in its title. */}
                    <span
                      title={kind === 'partner' ? rowName(key) : undefined}
                      className={cn('truncate', kind !== 'key' && kind !== 'partner' ? 'shrink-0' : since && 'shrink-[100]')}
                    >
                      {rowName(key)}
                    </span>
                    {key.mode === 'test' && (
                      <Badge variant="secondary" className="shrink-0 px-1.5 py-0 text-xs font-normal">
                        {t('badge_test')}
                      </Badge>
                    )}
                    {isColleagues(key) && (
                      <Badge
                        variant="secondary"
                        title={key.owner_name ?? undefined}
                        className={cn('max-w-56 truncate px-1.5 py-0 text-xs font-normal', yields)}
                      >
                        {key.owner_name ? t('badge_colleague_named', { name: key.owner_name }) : t('badge_colleague')}
                      </Badge>
                    )}
                    {/* A service account's key acts as the account, not as
                        the person who sponsors it: marked so it is not read
                        as one of their own connections. */}
                    {key.service_account && (
                      <Badge variant="secondary" className={cn('max-w-48 truncate px-1.5 py-0 text-xs font-normal', yields)}>
                        {t('badge_service_account', { name: key.service_account.name })}
                      </Badge>
                    )}
                    {/* The viewer's own row says who connected it in the title; a colleague's row says it in its badge.
                        Flex shrinks in proportion, so at a plain shrink it lost its last digit beside a badge that
                        still had room to give: it shrinks only once the badge is down to its padding, which from
                        450px of list width never happens (columnAt), and then ends in an ellipsis. */}
                    {since && (
                      <span
                        className="min-w-0 shrink-[0.001] truncate text-xs text-muted-foreground"
                        title={key.is_own !== false ? t('shared_name_since_you', { date: formatDateLong(key.created_at, locale) }) : since}
                      >
                        {since}
                      </span>
                    )}
                  </span>
                  <span className={cn('col-start-3 ml-3 hidden max-w-32 truncate text-xs text-muted-foreground', columnAt.via)}>
                    {kind === 'key' ? (
                      <span className="font-mono">{key.key_prefix}...</span>
                    ) : (
                      t('via_signin')
                    )}
                  </span>
                  <span className={cn('col-start-4 ml-3 hidden max-w-28 text-xs text-muted-foreground', columnAt.perms)}>
                    <PermissionSummary scopes={key.scopes ?? []} source={key.source} />
                  </span>
                  {/* Only the key's owner may change its companies (the
                      route answers 403 for anyone else), and "2 of 5" is
                      counted against the viewer's companies, so another
                      user's key shows no company control. */}
                  {hasCompanyPicker && key.is_own && (
                    <Button
                      variant="ghost"
                      className={cn('col-start-5 ml-3 hidden max-w-36 text-xs font-normal text-muted-foreground', columnAt.companies)}
                      disabled={!canWrite}
                      title={lockedTitle ?? companiesLabel}
                      onClick={() => setEditingCompanies(key)}
                      aria-label={t('companies_edit', { name: rowName(key) })}
                    >
                      <BuildingOfficeIcon className="h-4 w-4" />
                      <span className="truncate">{companiesLabel}</span>
                    </Button>
                  )}
                  {/* The largest amount the key may post on its own; above it
                      a person approves (lib/pending-operations/unattended-limit.ts).
                      ph-no-capture: the aria-label holds the key's name, and
                      session replay records attributes unmasked. */}
                  {canSetLimit && (
                    <Button
                      variant="ghost"
                      className={cn('ph-no-capture col-start-6 ml-3 hidden max-w-[8.5rem] text-xs font-normal tabular-nums text-muted-foreground', columnAt.limit)}
                      disabled={!canWrite}
                      title={lockedTitle ?? limitLabel}
                      onClick={() => setEditingLimit(key)}
                      aria-label={t('limit_edit', { name: rowName(key) })}
                    >
                      <span className="truncate">{limitLabel}</span>
                    </Button>
                  )}
                  <span className="col-start-7 ml-3 whitespace-nowrap text-right text-xs tabular-nums text-muted-foreground">
                    {key.last_used_at ? formatDateLong(key.last_used_at, locale) : t('never_used')}
                  </span>
                  <div className="col-start-8 ml-3 flex max-w-24 flex-wrap justify-end @min-[760px]:max-w-none">
                    {/* can_rotate says which keys rotate (the route): a service-account key named like the sign-in's key does. */}
                    {key.can_rotate && !key.revoked_at && !key.client && canWrite && onKeyRotated && (
                      <Button
                        variant="ghost"
                        className="ph-no-capture text-muted-foreground"
                        disabled={rotatingId !== null}
                        loading={rotatingId === key.id}
                        onClick={() => rotate(key)}
                        aria-label={t('rotate_aria', { name: rowName(key) })}
                      >
                        {t('rotate_confirm')}
                      </Button>
                    )}
                    <Button
                      variant="ghost"
                      className="text-muted-foreground hover:text-destructive"
                      disabled={!canWrite || rotatingId === key.id}
                      title={lockedTitle}
                      onClick={() => disconnect(key)}
                      aria-label={t('disconnect_aria', { name: rowName(key) })}
                    >
                      {key.source === 'signin' ? t('disconnect') : t('revoke_confirm')}
                    </Button>
                  </div>
                </li>
              )
            })}
          </ul>
          {stale.length > 0 && (
            <AttnLine className="px-1 pt-3">
              {stale.length === 1
                ? t('stale_one', { name: rowName(stale[0]), days: STALE_AFTER_DAYS })
                : t('stale_many', { count: stale.length, days: STALE_AFTER_DAYS })}
            </AttnLine>
          )}
        </SettingsGroup>
      )}
      <SettingsGroup wide label={t(hasOwnConnection ? 'add_connection' : 'something_else')}>
        {tiles(hasOwnConnection ? undefined : 'claude')}
      </SettingsGroup>

      <ConnectClientDialog target={target} origin={origin} initialSet={dialogSet} onClose={() => setTarget(null)} />
      {editingCompanies && (
        <KeyCompaniesDialog
          key={editingCompanies.id}
          keyRow={editingCompanies}
          name={rowName(editingCompanies)}
          companies={companies}
          onClose={() => setEditingCompanies(null)}
          onSaved={() => onKeysChanged?.()}
        />
      )}
      {editingLimit && (
        <KeyLimitDialog
          key={editingLimit.id}
          keyRow={editingLimit}
          name={rowName(editingLimit)}
          onClose={() => setEditingLimit(null)}
          onSaved={() => onKeysChanged?.()}
        />
      )}
      <DestructiveConfirmDialog {...dialogProps} />
    </>
  )
}
