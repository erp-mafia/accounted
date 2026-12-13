'use client'

import { useTranslations } from 'next-intl'
import { useState } from 'react'
import { ArrowUpRightIcon } from '@/components/icons'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { SettingsSeg } from '@/components/settings/SettingsRows'
import { CopyBlock } from '@/components/settings/CopyBlock'
import { AI_CLIENTS } from '@/lib/onboarding/ai-clients'
import { claudeConnectorLink, mcpServerUrl, sideDoorServerUrl } from '@/lib/onboarding/checklist'
import { getBranding } from '@/lib/branding/service'

const branding = getBranding()
const connectorName = branding.appName.toLowerCase()

/** claude.ai's connector list, where a Team member finds the connector their owner added. */
export const CLAUDE_CONNECTORS_HOME = AI_CLIENTS.find((c) => c.id === 'claude')?.home ?? 'https://claude.ai/customize/connectors'

/** The clients the Settings tiles offer, in display order. */
export const CONNECT_TARGETS = ['claude', 'chatgpt', 'grok', 'gemini', 'copilot', 'claude-code', 'cursor', 'other'] as const
export type ConnectTarget = (typeof CONNECT_TARGETS)[number]

/**
 * One way of connecting a client: its numbered steps (i18n `steps_<set>_<n>`
 * with a `_note` each) and the snippet to copy. A client with more than one
 * way (claude.ai sign-in vs Claude Desktop with a key) offers them as modes.
 */
type StepSet =
  | 'claude_signin'
  | 'claude_team'
  | 'claude_desktop'
  | 'chatgpt'
  | 'grok'
  | 'gemini'
  | 'copilot'
  | 'copilot_key'
  | 'code_plugin'
  | 'code_signin'
  | 'code_key'
  | 'cursor'
  | 'other'

interface Mode {
  set: StepSet
  steps: number
  /** i18n key for the mode's segment label; omitted when there is one mode. */
  label?: string
  /** What to copy; omitted when there is nothing to paste. */
  snippet?: (origin: string) => string
  /** i18n key for a line above the snippet. */
  snippetLabel?: string
  /** Where the Open button goes in this mode, overriding the client's page. */
  href?: string
}

const MODES: Record<ConnectTarget, Mode[]> = {
  claude: [
    {
      set: 'claude_signin',
      steps: 3,
      label: 'mode_signin',
      // claude.ai's Add-custom-connector dialog probes the URL without
      // credentials and pre-fills Authentication "None" when the lazy
      // handshake answers 200, which blocks the sign-in later. The eager
      // flag makes every tokenless request answer the 401 challenge
      // (extensions/general/mcp-server/auth-mode.ts).
      snippet: (origin) => mcpServerUrl({ origin, client: 'claude-connector', eagerAuth: true }),
      snippetLabel: 'claude_manual_label',
    },
    {
      // On Claude Team and Enterprise only an owner adds a custom connector;
      // every other member clicks Connect on the one already there, so the
      // prefilled Add link is a dead end for them. Each member still signs in
      // to us on their own: the connector is shared, the grant is personal.
      set: 'claude_team',
      steps: 3,
      label: 'mode_team',
      href: CLAUDE_CONNECTORS_HOME,
    },
    {
      set: 'claude_desktop',
      steps: 3,
      label: 'mode_desktop_key',
      // ACCOUNTED_URL is emitted so self-hosted and white-label instances get
      // a config that points at their own host: the bridge otherwise defaults
      // to the hosted endpoint. The key value keeps the `gnubok_sk_` wire
      // prefix on purpose.
      snippet: (origin) => `{
  "mcpServers": {
    "${connectorName}": {
      "command": "npx",
      "args": ["-y", "accounted-mcp"],
      "env": {
        "ACCOUNTED_API_KEY": "gnubok_sk_...",
        "ACCOUNTED_URL": "${mcpServerUrl({ origin, client: 'claude-desktop' })}",
        "ACCOUNTED_CLIENT": "claude-desktop"
      }
    }
  }
}`,
    },
  ],
  // ChatGPT's developer mode honours the lazy 401 and keeps the plain URL;
  // Grok's dialog probes like claude.ai's and needs the eager flag.
  // sideDoorServerUrl owns that difference.
  chatgpt: [{ set: 'chatgpt', steps: 3, snippet: (origin) => sideDoorServerUrl({ origin, door: 'chatgpt' }) }],
  grok: [{ set: 'grok', steps: 3, snippet: (origin) => sideDoorServerUrl({ origin, door: 'grok' }) }],
  // Gemini takes only a URL (no key field) and signs in over OAuth. The eager
  // flag answers its first tokenless request with the 401 challenge that
  // starts the sign-in, as for claude.ai and Grok, rather than a lazy 200 its
  // dialog could read as a server without authentication.
  gemini: [
    {
      set: 'gemini',
      steps: 3,
      snippet: (origin) => mcpServerUrl({ origin, client: 'gemini', eagerAuth: true }),
      // Google's eligibility rules for custom apps, so a user outside them
      // learns it here rather than from a missing menu in Gemini.
      snippetLabel: 'gemini_availability_label',
    },
  ],
  // Copilot Studio adds the server as a tool in an agent (Model Context
  // Protocol in its onboarding wizard). With OAuth 2.0 and Dynamic discovery
  // it registers itself and each user signs in; the eager flag answers its
  // tokenless discovery call with the 401 challenge. With an API key it sends
  // the key in the header the maker names, so no challenge is needed. The last
  // step of each mode keeps the tool on User authentication: with Agent author
  // authentication every person who chats with the agent acts on the maker's
  // sign-in or key (learn.microsoft.com/microsoft-copilot-studio/
  // configure-no-maker-authentication).
  copilot: [
    {
      set: 'copilot',
      steps: 5,
      label: 'mode_signin',
      snippet: (origin) => mcpServerUrl({ origin, client: 'copilot', eagerAuth: true }),
    },
    {
      set: 'copilot_key',
      steps: 4,
      label: 'mode_key',
      snippet: (origin) => mcpServerUrl({ origin, client: 'copilot' }),
    },
  ],
  'claude-code': [
    {
      set: 'code_plugin',
      steps: 2,
      label: 'mode_plugin',
      snippet: () => '/plugin marketplace add erp-mafia/accounted\n/plugin install accounted@accounted',
    },
    {
      set: 'code_signin',
      steps: 2,
      label: 'mode_signin',
      // URL is quoted: unquoted `?` in the query string trips zsh globbing.
      snippet: (origin) =>
        `claude mcp add --transport http ${connectorName} "${mcpServerUrl({ origin, client: 'claude-code' })}"`,
    },
    {
      set: 'code_key',
      steps: 2,
      label: 'mode_key',
      snippet: (origin) => `claude mcp add --transport http ${connectorName} \\
  "${mcpServerUrl({ origin, client: 'claude-code' })}" \\
  --header "Authorization: Bearer gnubok_sk_..."`,
    },
  ],
  cursor: [
    {
      set: 'cursor',
      steps: 3,
      snippet: (origin) => `{
  "mcpServers": {
    "${connectorName}": {
      "url": "${mcpServerUrl({ origin, client: 'cursor' })}"
    }
  }
}`,
    },
  ],
  other: [{ set: 'other', steps: 3, snippet: (origin) => mcpServerUrl({ origin, client: 'other' }) }],
}

/** Where the dialog's "Open" button goes, for clients that have a page to open. */
function openHref(target: ConnectTarget, origin: string): string | null {
  switch (target) {
    case 'claude':
      // Opens Add-custom-connector with name and URL prefilled. It only
      // prefills the dialog, so the user still reviews and confirms, and
      // Anthropic's cloud must be able to reach the URL: on localhost or a
      // firewalled self-host the pasted address is the path.
      return claudeConnectorLink({ origin, appName: branding.appName })
    case 'chatgpt':
    case 'grok':
      return AI_CLIENTS.find((c) => c.id === target)?.home ?? null
    case 'gemini':
      return 'https://gemini.google.com/'
    case 'copilot':
      return 'https://copilotstudio.microsoft.com/'
    default:
      return null
  }
}

/** Display name for a tile/dialog: the shared AI_CLIENTS name, else an i18n label. */
export function useConnectTargetName(): (target: ConnectTarget) => string {
  const t = useTranslations('settings_api_keys')
  return (target) => AI_CLIENTS.find((c) => c.id === target)?.name ?? t(`target_${target.replace('-', '_')}`)
}

export function ConnectClientDialog({
  target,
  origin,
  onClose,
  initialSet,
  description,
}: {
  target: ConnectTarget | null
  /** window.location.origin, resolved after mount; '' until then. */
  origin: string
  onClose: () => void
  /** The mode to open on, when the caller knows better than the first one. */
  initialSet?: StepSet
  /** The line under the title. The default points at this page's list of connections, which only Settings has. */
  description?: string
}) {
  const t = useTranslations('settings_api_keys')
  const targetName = useConnectTargetName()
  // null until the user picks a mode: the dialog then opens on initialSet.
  const [pickedIndex, setPickedIndex] = useState<number | null>(null)

  const modes = target ? MODES[target] : []
  const modeIndex = pickedIndex ?? Math.max(0, modes.findIndex((m) => m.set === initialSet))
  const mode = modes[modeIndex] ?? modes[0]
  const href = mode?.href ?? (target && origin ? openHref(target, origin) : null)
  const name = target ? targetName(target) : ''

  function close() {
    setPickedIndex(null)
    onClose()
  }

  return (
    <Dialog open={target !== null} onOpenChange={(open) => !open && close()}>
      <DialogContent size="form">
        <DialogHeader>
          <DialogTitle>{t('connect_dialog_title', { name })}</DialogTitle>
          <DialogDescription>{description ?? t('connect_dialog_description')}</DialogDescription>
        </DialogHeader>

        {mode && (
          <div className="min-w-0 space-y-4">
            {modes.length > 1 && (
              <SettingsSeg
                aria-label={t('connect_mode_aria')}
                value={String(modeIndex)}
                onChange={(v) => setPickedIndex(Number(v))}
                options={modes.map((m, i) => ({ value: String(i), label: t(m.label ?? 'mode_signin') }))}
              />
            )}

            <ol className="space-y-2">
              {Array.from({ length: mode.steps }, (_, i) => i + 1).map((n) => (
                <li key={n} className="grid grid-cols-[20px_minmax(0,1fr)] items-baseline gap-3 text-sm">
                  <span className="inline-grid h-5 w-5 place-items-center rounded-full border border-border text-xs tabular-nums text-muted-foreground">
                    {n}
                  </span>
                  <span>
                    {t(`steps_${mode.set}_${n}`, { appName: branding.appName })}
                    <span className="text-muted-foreground">
                      {' · '}
                      {t(`steps_${mode.set}_${n}_note`, { appName: branding.appName })}
                    </span>
                  </span>
                </li>
              ))}
            </ol>

            {mode.snippetLabel && (
              <p className="text-xs text-muted-foreground">{t(mode.snippetLabel)}</p>
            )}
            {origin && mode.snippet ? <CopyBlock text={mode.snippet(origin)} copyAriaLabel={t('copy_aria')} /> : null}
          </div>
        )}

        <DialogFooter>
          <Button variant="outline" onClick={close}>
            {t('done')}
          </Button>
          {href && mode?.set !== 'claude_desktop' && (
            <Button asChild>
              <a href={href} target="_blank" rel="noopener noreferrer">
                {t('connect_open', { name })}
                <ArrowUpRightIcon className="ml-1.5 h-4 w-4" />
              </a>
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
