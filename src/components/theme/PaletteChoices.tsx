'use client'

import { useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent, type MouseEvent } from 'react'
import { useTranslations } from 'next-intl'
import { useTheme } from 'next-themes'
import { CheckIcon, PencilIcon } from '@/components/icons'
import { ATTN_ACTION_CLASS } from '@/components/ui/attn-line'
import { cn } from '@/lib/utils'
import {
  MAX_CUSTOM_PALETTES,
  cleanPaletteName,
  customPaletteChoice,
  generatePalette,
  newCustomPalette,
  nextPaletteName,
  paletteStyle,
  type CustomPalette,
} from '@/lib/theme/custom-palette'
import { changePalettes, choosePalette, settleLook } from '@/lib/theme/account-look'
import { usePaletteState } from '@/lib/theme/palette-store'
import { PALETTE_VALUES, type PaletteChoice } from '@/lib/theme/palettes'
import { useLookAccount } from './AccountLookProvider'
import { PaletteMakerDialog, type PaletteMakerValues } from './PaletteMakerDialog'
import './look.css'

interface Removed {
  palette: CustomPalette
  wasChosen: boolean
}

const noSubscription = () => () => {}

/**
 * The palette choices: the four shipped palettes and the ones this person
 * made, each a tile drawn in its own colours, then "Make your own colours".
 * A tile a person made has Change, which opens the maker on it (Remove is
 * there, with an undo here after). Picking applies at once, everywhere, as
 * the palette has always done, and is saved on the person's account. Shared
 * by the onboarding Your look step and Settings > Appearance. Drawn unseen until the browser's own choice is known
 * (its copy is in this browser's storage), so no wrong tile shows as chosen.
 */
export function PaletteChoices(props: PaletteChoicesProps) {
  // Another person can sign in from another tab: what was being made, or could be undone, was the last one's.
  return <Choices key={useLookAccount()?.owner} {...props} />
}

interface PaletteChoicesProps {
  'aria-label': string
  /** Shown in the maker's picture of the app. */
  companyName?: string
  className?: string
}

function Choices({
  'aria-label': ariaLabel,
  companyName,
  className,
}: PaletteChoicesProps) {
  const t = useTranslations('look')
  const tSettings = useTranslations('settings')
  const tCommon = useTranslations('common')
  const mounted = useSyncExternalStore(noSubscription, () => true, () => false)
  const { resolvedTheme } = useTheme()
  const dark = resolvedTheme === 'dark'
  const account = useLookAccount()
  const { palette, customPalettes } = usePaletteState()
  const ids = useId()
  const [maker, setMaker] = useState<{ open: boolean; editing: CustomPalette | null }>({ open: false, editing: null })
  const [removed, setRemoved] = useState<Removed | null>(null)
  const groupRef = useRef<HTMLDivElement | null>(null)
  const noteRef = useRef<HTMLDivElement | null>(null)
  // Where the focus goes when the maker closes: back to the button that
  // opened it, unless a save or a removal says otherwise.
  const focusAfterClose = useRef<(() => void) | null>(null)

  // Before the first paint: this person's palettes, never those of the last one here.
  useLayoutEffect(() => {
    if (account) void settleLook(account)
  }, [account])

  // A palette a person made, drawn in its own colours for the mode on screen.
  const customStyles = useMemo(
    () => new Map(customPalettes.map((p) => [p.id, paletteStyle(generatePalette(p.main, p.background)[dark ? 'dark' : 'light'])])),
    [customPalettes, dark],
  )
  const choices: { choice: PaletteChoice; label: string; custom?: CustomPalette }[] = [
    ...PALETTE_VALUES.map((p) => ({ choice: p, label: tSettings(`palette_${p}`) })),
    ...customPalettes.map((p) => ({ choice: customPaletteChoice(p.id), label: p.name, custom: p })),
  ]
  const defaultName = nextPaletteName(customPalettes, t('default_name'))

  const focusTile = (choice: PaletteChoice) =>
    groupRef.current?.querySelector<HTMLButtonElement>(`[data-palette-choice="${CSS.escape(choice)}"]`)?.focus()

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if ((event.target as HTMLElement).getAttribute('role') !== 'radio') return
    const dir =
      event.key === 'ArrowRight' || event.key === 'ArrowDown' ? 1 : event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1 : 0
    if (!dir) return
    event.preventDefault()
    const at = choices.findIndex((c) => c.choice === palette)
    const next = choices[(at + dir + choices.length) % choices.length].choice
    choosePalette(next)
    focusTile(next)
  }

  const openMaker = (editing: CustomPalette | null) => (event: MouseEvent<HTMLButtonElement>) => {
    const opener = event.currentTarget
    focusAfterClose.current = () => {
      // Another tab can take the button away (its palette removed) or switch it off (the list full): then the chosen tile.
      if (opener.isConnected && !opener.disabled) opener.focus()
      else groupRef.current?.querySelector<HTMLButtonElement>('[aria-checked="true"]')?.focus()
    }
    setMaker({ open: true, editing })
  }

  function save(values: PaletteMakerValues) {
    const { id, at } = maker.editing ?? newCustomPalette(customPalettes)
    const entry = { ...values, id, at, name: cleanPaletteName(values.name) || defaultName }
    // Added when the list does not have it: a new one, or one removed in another tab while it was changed here.
    changePalettes(
      (now) => (now.some((p) => p.id === id) ? now.map((p) => (p.id === id ? entry : p)) : [...now, entry]),
      customPaletteChoice(id),
    )
    setRemoved(null)
    focusAfterClose.current = () => focusTile(customPaletteChoice(id))
    setMaker((m) => ({ ...m, open: false }))
  }

  function remove() {
    const editing = maker.editing
    if (!editing) return
    const current = customPalettes.find((p) => p.id === editing.id)
    // Not in the list: another tab has removed it already, and there is nothing to undo here.
    if (current) {
      setRemoved({ palette: current, wasChosen: palette === customPaletteChoice(editing.id) })
      changePalettes((now) => now.filter((p) => p.id !== editing.id))
      focusAfterClose.current = () => noteRef.current?.querySelector<HTMLButtonElement>('button')?.focus()
    }
    setMaker((m) => ({ ...m, open: false }))
  }

  function undo() {
    if (!removed) return
    const choice = customPaletteChoice(removed.palette.id)
    changePalettes(
      // Saved again from another tab meanwhile: that one stays.
      (now) => (now.some((p) => p.id === removed.palette.id) ? now : [...now, removed.palette]),
      removed.wasChosen ? choice : undefined,
    )
    setRemoved(null)
    requestAnimationFrame(() => focusTile(choice))
  }

  const full = customPalettes.length >= MAX_CUSTOM_PALETTES

  return (
    <div className={cn(className, !mounted && 'invisible')}>
      <div ref={groupRef} role="radiogroup" aria-label={ariaLabel} onKeyDown={handleKeyDown} className="lk-tiles">
        {choices.map(({ choice, label, custom }) => {
          const chosen = choice === palette
          return (
            <div
              key={choice}
              className={cn('lk-tile-wrap', custom && 'is-wide')}
              data-palette-preview={custom ? undefined : choice}
              style={custom ? customStyles.get(custom.id) : undefined}
            >
              <button
                type="button"
                role="radio"
                aria-checked={chosen}
                tabIndex={chosen ? 0 : -1}
                data-palette-choice={choice}
                className="lk-tile lk-pal"
                onClick={() => choosePalette(choice)}
              >
                <span className="lk-plate" aria-hidden="true">
                  <CheckIcon className="size-3.5" strokeWidth={2.5} />
                </span>
                <span id={custom && `${ids}${custom.id}-name`} className="lk-name">{label}</span>
              </button>
              {custom && (
                <button
                  type="button"
                  className="lk-change"
                  // "Change" and the name, read from the two texts: session
                  // replays record attributes, so the name never goes into one.
                  aria-labelledby={`${ids}${custom.id}-change ${ids}${custom.id}-name`}
                  onClick={openMaker(custom)}
                >
                  <PencilIcon aria-hidden="true" className="size-3" />
                  <span id={`${ids}${custom.id}-change`}>{t('change')}</span>
                </button>
              )}
            </div>
          )
        })}
      </div>
      <button
        type="button"
        className="lk-tile lk-make"
        disabled={full}
        title={full ? t('make_full', { count: MAX_CUSTOM_PALETTES }) : undefined}
        onClick={openMaker(null)}
      >
        <span className="lk-plate" aria-hidden="true" />
        <span className="lk-name">{t('make')}</span>
      </button>
      <div ref={noteRef} className="lk-note" role="status">
        {removed && (
          <>
            <span>{t('removed', { name: removed.palette.name })}</span>
            <button type="button" className={ATTN_ACTION_CLASS} onClick={undo}>
              {tCommon('undo')}
            </button>
          </>
        )}
      </div>
      <PaletteMakerDialog
        open={maker.open}
        onOpenChange={(open) => setMaker((m) => ({ ...m, open }))}
        editing={maker.editing}
        defaultName={defaultName}
        dark={dark}
        companyName={companyName}
        onSave={save}
        onRemove={remove}
        onCloseAutoFocus={(event) => {
          event.preventDefault()
          focusAfterClose.current?.()
        }}
      />
    </div>
  )
}
