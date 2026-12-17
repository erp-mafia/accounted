'use client'

import { useId, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react'
import { useTranslations } from 'next-intl'
import { CheckIcon } from '@/components/icons'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { submitOnEnter } from '@/components/ui/dialog-keyboard'
import { FIELD_CLASS, FIELD_LINE_CLASS } from '@/components/ui/field-classes'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { SegmentedControl } from '@/components/ui/segmented-control'
import { cn } from '@/lib/utils'
import {
  CUSTOM_PALETTE_NAME_MAX,
  NEW_PALETTE_BACKGROUND,
  NEW_PALETTE_MAIN,
  generatePalette,
  hexToHsv,
  hsvToHex,
  normalizeHex,
  type CustomPalette,
  type Hsv,
} from '@/lib/theme/custom-palette'
import { PALETTE_SWATCHES } from '@/lib/theme/palette-swatches'
import { PalettePreview } from './PalettePreview'
import './look.css'

type Target = 'main' | 'background'
const TARGETS = ['main', 'background'] as const

/**
 * The colour field's range: saturation across, value (brightness) down. A
 * background is only ever a light tint, so its field holds just those.
 */
const RANGE: Record<Target, { sMax: number; vMin: number }> = {
  main: { sMax: 1, vMin: 0 },
  background: { sMax: 0.14, vMin: 0.95 },
}

const clamp01 = (x: number) => Math.max(0, Math.min(1, x))

function fieldBackground(target: Target, hue: number): string {
  const pure = hsvToHex([hue, 1, 1])
  return target === 'main'
    ? `linear-gradient(to top, #000, rgb(0 0 0 / 0)), linear-gradient(to right, #fff, rgb(255 255 255 / 0)), ${pure}`
    : `linear-gradient(to bottom, rgb(0 0 0 / 0), rgb(0 0 0 / 0.05)), linear-gradient(to right, rgb(255 255 255 / 1), rgb(255 255 255 / 0.86)), ${pure}`
}

export interface PaletteMakerValues {
  name: string
  main: string
  background: string
}

/**
 * "Make your own colours": a main colour and a background, from the ready
 * swatches, the colour field and its hue slider, or a typed colour code, with
 * the app drawn in them beside the controls. The page behind changes only on
 * Save. In dark mode only the main colour is picked: the dark surfaces take
 * the background's hue by themselves (generatePalette).
 */
export function PaletteMakerDialog({
  open,
  onOpenChange,
  editing,
  defaultName,
  dark,
  companyName,
  onSave,
  onRemove,
  onCloseAutoFocus,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** The palette being changed; null makes a new one. */
  editing: CustomPalette | null
  /** The name a new palette gets when none is typed. */
  defaultName: string
  /** The page is in dark mode. */
  dark: boolean
  companyName?: string
  onSave: (values: PaletteMakerValues) => void
  /** Removes the palette being changed. */
  onRemove: () => void
  /** Where the focus goes as the dialog closes; prevent the event to move it yourself. */
  onCloseAutoFocus: (event: Event) => void
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="wide" onCloseAutoFocus={onCloseAutoFocus}>
        {/* Mounted with each opening, so every opening starts from the palette (or the defaults). */}
        {open && (
          <MakerBody
            editing={editing}
            defaultName={defaultName}
            dark={dark}
            companyName={companyName}
            onCancel={() => onOpenChange(false)}
            onSave={onSave}
            onRemove={onRemove}
          />
        )}
      </DialogContent>
    </Dialog>
  )
}

function MakerBody({
  editing,
  defaultName,
  dark,
  companyName,
  onCancel,
  onSave,
  onRemove,
}: {
  editing: CustomPalette | null
  defaultName: string
  dark: boolean
  companyName?: string
  onCancel: () => void
  onSave: (values: PaletteMakerValues) => void
  onRemove: () => void
}) {
  const t = useTranslations('look')
  const tCommon = useTranslations('common')
  const ids = useId()
  const [colours, setColours] = useState<Record<Target, Hsv>>(() => ({
    main: hexToHsv(editing?.main ?? NEW_PALETTE_MAIN),
    background: hexToHsv(editing?.background ?? NEW_PALETTE_BACKGROUND),
  }))
  const [name, setName] = useState(editing?.name ?? defaultName)
  const [picked, setPicked] = useState<Target>('main')
  // The colour code while it is typed (bad: left with too few digits); null shows the colour's own code.
  const [code, setCode] = useState<{ text: string; bad: boolean } | null>(null)
  const codeRef = useRef<HTMLInputElement | null>(null)
  const halfTyped = !!code && code.text.length > 0 && code.text.length < 6
  const target: Target = dark ? 'main' : picked
  const hsv = colours[target]
  const hex = hsvToHex(hsv)
  const mainHex = hsvToHex(colours.main)
  const backgroundHex = hsvToHex(colours.background)
  const generated = useMemo(() => generatePalette(mainHex, backgroundHex), [mainHex, backgroundHex])
  const range = RANGE[target]

  const note = dark
    ? null
    : generated.notes.lightenedBackground
      ? t('check_lightened')
      : generated.notes.darkenedMain
        ? t('check_darkened')
        : null

  function set(next: Hsv) {
    setColours((c) => ({ ...c, [target]: next }))
    setCode(null)
  }

  /* ── colour field ── */
  function fieldAt(e: PointerEvent<HTMLDivElement>) {
    const r = e.currentTarget.getBoundingClientRect()
    const x = clamp01((e.clientX - r.left) / r.width)
    const y = clamp01((e.clientY - r.top) / r.height)
    set([hsv[0], x * range.sMax, 1 - y * (1 - range.vMin)])
  }
  function hueAt(e: PointerEvent<HTMLDivElement>) {
    const r = e.currentTarget.getBoundingClientRect()
    set([Math.min(359.9, clamp01((e.clientX - r.left) / r.width) * 360), hsv[1], hsv[2]])
  }
  const drag = (at: (e: PointerEvent<HTMLDivElement>) => void) => ({
    onPointerDown(e: PointerEvent<HTMLDivElement>) {
      e.currentTarget.setPointerCapture(e.pointerId)
      e.currentTarget.focus({ preventScroll: true, focusVisible: false } as FocusOptions)
      at(e)
    },
    onPointerMove(e: PointerEvent<HTMLDivElement>) {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) at(e)
    },
  })
  function fieldKey(e: KeyboardEvent<HTMLDivElement>) {
    const step = e.shiftKey ? 0.1 : 0.01
    const sStep = step * range.sMax
    const vStep = step * (1 - range.vMin)
    const moves: Record<string, Hsv> = {
      ArrowLeft: [hsv[0], Math.max(0, hsv[1] - sStep), hsv[2]],
      ArrowRight: [hsv[0], Math.min(range.sMax, hsv[1] + sStep), hsv[2]],
      ArrowUp: [hsv[0], hsv[1], Math.min(1, hsv[2] + vStep)],
      ArrowDown: [hsv[0], hsv[1], Math.max(range.vMin, hsv[2] - vStep)],
    }
    if (!moves[e.key]) return
    e.preventDefault()
    set(moves[e.key])
  }
  function hueKey(e: KeyboardEvent<HTMLDivElement>) {
    const step = e.shiftKey ? 10 : 1
    const down = (hsv[0] - step + 360) % 360
    const up = (hsv[0] + step) % 360
    const moves: Record<string, number> = { ArrowLeft: down, ArrowDown: down, ArrowRight: up, ArrowUp: up, Home: 0, End: 359 }
    if (moves[e.key] === undefined) return
    e.preventDefault()
    set([moves[e.key], hsv[1], hsv[2]])
  }

  /* ── swatches ── */
  const swatches = PALETTE_SWATCHES[target]
  function swatchKey(e: KeyboardEvent<HTMLDivElement>) {
    const dir = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 0
    if (!dir) return
    e.preventDefault()
    const at = swatches.findIndex((s) => s.hex === hex)
    const next = swatches[(at + dir + swatches.length) % swatches.length]
    set(hexToHsv(next.hex))
    e.currentTarget.querySelector<HTMLButtonElement>(`[data-hex="${next.hex}"]`)?.focus()
  }
  const swatchChecked = swatches.some((s) => s.hex === hex)

  /* ── colour code ── */
  function typeCode(value: string) {
    const v = value.replace(/[^0-9a-fA-F]/g, '').slice(0, 6).toUpperCase()
    setCode({ text: v, bad: false })
    const parsed = v.length === 6 ? normalizeHex(v) : null
    if (parsed) setColours((c) => ({ ...c, [target]: hexToHsv(parsed) }))
  }
  function leaveCode() {
    setCode((c) => (halfTyped && c ? { ...c, bad: true } : null))
  }

  function save() {
    // The colour on screen is not the one being typed: ask for the rest of it rather than save another.
    if (halfTyped) {
      leaveCode()
      codeRef.current?.focus()
      codeRef.current?.scrollIntoView({ block: 'nearest' })
      return
    }
    onSave({ name, main: mainHex, background: backgroundHex })
  }

  return (
    // Enter in a text field saves, as in the app's other dialogs.
    <div className="contents" onKeyDown={(e) => submitOnEnter(e, save, true)}>
      <DialogHeader>
        {/* Masked in session replays: the name is the person's own text. */}
        <DialogTitle data-ph-mask={editing ? '' : undefined}>{editing ? t('maker_title_change', { name: editing.name }) : t('maker_title')}</DialogTitle>
      </DialogHeader>
      <div className="lk-dbody">
        <div className="lk-dprev">
          <PalettePreview tokens={dark ? generated.dark : generated.light} companyName={companyName} />
          <p className={note ? 'lk-check is-warn' : 'lk-check'} role="status">
            <i aria-hidden="true" />
            {note ?? t('check_ok')}
          </p>
        </div>
        <div className="lk-dleft">
          {!dark && (
            <SegmentedControl<Target>
              value={picked}
              onChange={(v) => {
                setPicked(v)
                setCode(null)
              }}
              aria-label={t('maker_which')}
              className="flex w-full [&>button]:flex-1 [&>button]:justify-center"
              options={TARGETS.map((v) => ({
                value: v,
                label: (
                  <>
                    <span className="lk-tabdot" style={{ background: hsvToHex(colours[v]) }} aria-hidden="true" />
                    {t(`maker_${v}`)}
                  </>
                ),
              }))}
            />
          )}
          <div role="group" aria-label={t(`maker_${target}`)}>
            <div className="lk-dots" role="radiogroup" aria-label={t(`maker_${target}_swatches`)} onKeyDown={swatchKey}>
              {swatches.map((s, i) => {
                const on = s.hex === hex
                return (
                  <button
                    key={s.hex}
                    type="button"
                    className="lk-dot"
                    role="radio"
                    aria-checked={on}
                    tabIndex={on || (!swatchChecked && i === 0) ? 0 : -1}
                    aria-label={t(`swatch_${s.key}`)}
                    title={t(`swatch_${s.key}`)}
                    data-hex={s.hex}
                    onClick={() => set(hexToHsv(s.hex))}
                  >
                    <span className="lk-dot-c" style={{ background: s.hex, color: s.check }}>
                      <CheckIcon aria-hidden="true" className="size-3.5" strokeWidth={2.5} />
                    </span>
                  </button>
                )
              })}
            </div>
            <div className="lk-pick">
              <div
                className="lk-field"
                role="slider"
                tabIndex={0}
                aria-label={t(`maker_${target}_shade`)}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={Math.round(hsv[2] * 100)}
                aria-valuetext={hex}
                style={{ background: fieldBackground(target, hsv[0]) }}
                onKeyDown={fieldKey}
                {...drag(fieldAt)}
              >
                <span
                  className="lk-knob"
                  style={{
                    left: `${clamp01(hsv[1] / range.sMax) * 100}%`,
                    top: `${clamp01((1 - hsv[2]) / (1 - range.vMin)) * 100}%`,
                    background: hex,
                  }}
                />
              </div>
              <div
                className="lk-hue"
                role="slider"
                tabIndex={0}
                aria-label={t(`maker_${target}_hue`)}
                aria-valuemin={0}
                aria-valuemax={359}
                aria-valuenow={Math.round(hsv[0])}
                onKeyDown={hueKey}
                {...drag(hueAt)}
              >
                <span className="lk-knob" style={{ left: `${(hsv[0] / 360) * 100}%`, background: hsvToHex([hsv[0], 1, 1]) }} />
              </div>
            </div>
            <div className="lk-code-row">
              <label className={cn(FIELD_CLASS, FIELD_LINE_CLASS, 'lk-code w-fit items-center focus-within:field-focus', code?.bad && 'field-invalid')}>
                <span className="lk-code-sw" style={{ background: hex }} aria-hidden="true" />
                <span className="text-muted-foreground" aria-hidden="true">
                  #
                </span>
                <input
                  ref={codeRef}
                  type="text"
                  inputMode="text"
                  maxLength={7}
                  autoComplete="off"
                  autoCapitalize="characters"
                  spellCheck={false}
                  aria-label={t('maker_code')}
                  aria-invalid={code?.bad || undefined}
                  aria-describedby={code?.bad ? `${ids}-code-err` : undefined}
                  value={code?.text ?? hex.slice(1)}
                  onChange={(e) => typeCode(e.target.value)}
                  onBlur={leaveCode}
                />
              </label>
              {code?.bad && (
                <p id={`${ids}-code-err`} className="lk-err">
                  {t('maker_code_error')}
                </p>
              )}
            </div>
          </div>
        </div>
        <div className="lk-dname">
          <Label htmlFor={`${ids}-name`}>{t('maker_name')}</Label>
          <Input
            id={`${ids}-name`}
            className="mt-1.5"
            value={name}
            maxLength={CUSTOM_PALETTE_NAME_MAX}
            placeholder={defaultName}
            autoComplete="off"
            onChange={(e) => setName(e.target.value)}
          />
        </div>
      </div>
      <DialogFooter>
        {editing && (
          <Button variant="ghost" className="text-muted-foreground sm:mr-auto" onClick={onRemove}>
            {t('maker_remove')}
          </Button>
        )}
        <Button variant="outline" onClick={onCancel}>
          {tCommon('cancel')}
        </Button>
        <Button onClick={save}>{editing ? t('maker_save_changes') : t('maker_save')}</Button>
      </DialogFooter>
    </div>
  )
}
