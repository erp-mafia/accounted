'use client'

import { useTranslations } from 'next-intl'
import { PercentBadgeIcon } from '@/components/icons'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/info-tooltip'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { isReverseChargeKind } from '@/lib/bookkeeping/vat-entries'
import type { DomesticVatKind, DomesticVatState } from '@/lib/bookkeeping/voucher-line-domestic-vat'
import {
  DEFAULT_VOUCHER_LINE_VAT_RATE,
  VOUCHER_LINE_VAT_KINDS,
  VOUCHER_LINE_VAT_RATES,
  isVoucherLineVatRate,
  vatCodeBasisBox,
  type VoucherLineVatCode,
  type VoucherLineVatCodeRule,
  type VoucherLineVatRate,
} from '@/lib/bookkeeping/voucher-line-vat-code'
import { cn } from '@/lib/utils'

type TakesVatCode = Exclude<VoucherLineVatCodeRule, { mode: 'none' }>

/** "Omvänd moms 25 % · ruta 22": the rate and the box the base lands in. */
function useVatCodeText() {
  const t = useTranslations('journal_form')
  return (rule: TakesVatCode, code: VoucherLineVatCode) =>
    t('vat_code_badge', {
      rate: Math.round(code.rate * 100),
      box: vatCodeBasisBox(rule, code).replace('ruta', ''),
    })
}

/** Which momskod a line carries, shown under its description (not by colour alone). */
export function LineVatCodeBadge({ rule, code }: { rule: TakesVatCode; code: VoucherLineVatCode }) {
  const text = useVatCodeText()
  return (
    <Badge variant="outline" className="mt-1 mr-1 text-xs font-normal tabular-nums">
      {text(rule, code)}
    </Badge>
  )
}

interface LineVatCodeMenuProps {
  /**
   * What the line's account allows (lib/bookkeeping/voucher-line-vat-code.ts).
   * None on a sale row, which takes svensk moms alone (`domestic`).
   */
  rule: VoucherLineVatCodeRule
  /** The momskod that applies to the line now, null when none does. */
  code: VoucherLineVatCode | null
  /** A code; null switches an account's own code off; undefined is no choice. */
  onChange: (code: VoucherLineVatCode | null | undefined) => void
  /**
   * Svensk moms on the line (lib/bookkeeping/voucher-line-domestic-vat.ts):
   * what may be picked now, the pick, whether it is a purchase's ingående
   * moms or a sale's utgående, and the rate a sales account books at itself,
   * marked in the list. Absent where it is not offered: an account with its
   * own box, a company without VAT registration.
   */
  domestic?: {
    state: DomesticVatState
    onPick: (rate: VoucherLineVatRate) => void
    kind: DomesticVatKind
    accountRate?: VoucherLineVatRate | null
  }
  /**
   * The row also shows another action (the dimension button): the button is
   * the % symbol alone, since the row actions column holds three icons.
   * Otherwise it says "Moms" in the room of two.
   */
  compact?: boolean
}

/**
 * Picks the moms of one konteringsrad (crm#1096). On an ordinary cost
 * account: svensk moms at 25, 12 or 6 %, which the host splits out of the
 * row's amount, or the reverse-charge purchase type and its self-assessed
 * rate. On a sale in ruta 05: utgående moms at 25, 12 or 6 % alone. On an account that reports its own ruta 20-24, box and rate are the
 * account's, so the code is only on or off. The lines a code generates render
 * under the row; this menu only sets the code.
 *
 * The button says what it is: the word "Moms" where the row has
 * room, and the app's own tooltip on every hover, which the browser's title
 * did not show reliably. A % symbol alone beside the bin read as a remove
 * button.
 */
export function LineVatCodeMenu({ rule, code, onChange, domestic, compact = false }: LineVatCodeMenuProps) {
  const t = useTranslations('journal_form')
  const text = useVatCodeText()
  const sale = domestic?.kind === 'sale'
  const domesticRate = !code && domestic?.state.status === 'ready' ? domestic.state.rate : null
  const percent = (rate: number) => Math.round(rate * 100)
  const current = code && rule.mode !== 'none'
    ? text(rule, code)
    : domesticRate
      ? t(sale ? 'vat_code_sale_current' : 'vat_code_domestic_current', { rate: percent(domesticRate) })
      : null
  const label = current ? t('vat_code_current', { code: current }) : t('vat_code_aria')
  const tone = current ? 'text-foreground' : 'text-muted-foreground'
  if (rule.mode === 'none' && !sale) return null

  return (
    <DropdownMenu>
      <Tooltip>
        <TooltipTrigger asChild>
          <DropdownMenuTrigger asChild>
            {compact ? (
              <Button variant="ghost" size="icon" aria-label={label} className={tone}>
                <PercentBadgeIcon className="h-4 w-4" />
              </Button>
            ) : (
              <Button variant="ghost" aria-label={label} className={cn('px-1.5 text-xs', tone)}>
                {t('vat_code_button')}
              </Button>
            )}
          </DropdownMenuTrigger>
        </TooltipTrigger>
        <TooltipContent side="top" className="max-w-[280px]">
          {current ? label : t(sale ? 'vat_code_tooltip_sale' : domestic ? 'vat_code_tooltip_domestic' : 'vat_code_tooltip')}
        </TooltipContent>
      </Tooltip>
      <DropdownMenuContent
        align="end"
        className="max-h-[var(--radix-dropdown-menu-content-available-height)] w-72 overflow-y-auto"
      >
        {rule.mode === 'fixed' ? (
          <>
            <DropdownMenuLabel>{t('vat_code_label')}</DropdownMenuLabel>
            <DropdownMenuRadioGroup
              value={code ? 'on' : 'none'}
              onValueChange={(value) => onChange(value === 'on' ? rule.code : null)}
            >
              <DropdownMenuRadioItem value="none">{t('vat_code_none')}</DropdownMenuRadioItem>
              <DropdownMenuRadioItem value="on">
                {t('vat_code_account_option', {
                  rate: Math.round(rule.code.rate * 100),
                  box: rule.box.replace('ruta', ''),
                })}
              </DropdownMenuRadioItem>
            </DropdownMenuRadioGroup>
            <DropdownMenuSeparator />
            <p className="px-2 py-1 text-xs text-muted-foreground">{t('vat_code_account_help')}</p>
          </>
        ) : (
          <>
            <DropdownMenuRadioGroup
              value={code?.kind ?? (domesticRate ? String(domesticRate) : 'none')}
              onValueChange={(value) => {
                const rate = Number(value)
                if (domestic && isVoucherLineVatRate(rate)) {
                  domestic.onPick(rate)
                  return
                }
                onChange(
                  isReverseChargeKind(value)
                    ? { kind: value, rate: code?.rate ?? DEFAULT_VOUCHER_LINE_VAT_RATE }
                    : undefined,
                )
              }}
            >
              {!domestic && <DropdownMenuLabel>{t('vat_code_label')}</DropdownMenuLabel>}
              <DropdownMenuRadioItem value="none">{t('vat_code_none')}</DropdownMenuRadioItem>
              {domestic && (
                <>
                  <DropdownMenuSeparator />
                  <DropdownMenuLabel>{t('vat_code_domestic_label')}</DropdownMenuLabel>
                  {VOUCHER_LINE_VAT_RATES.map((rate) => (
                    <DropdownMenuRadioItem
                      key={rate}
                      value={String(rate)}
                      disabled={domestic.state.status !== 'ready'}
                    >
                      {t(rate === domestic.accountRate ? 'vat_code_rate_option_account' : 'vat_code_rate_option', {
                        rate: percent(rate),
                      })}
                    </DropdownMenuRadioItem>
                  ))}
                  <p className="px-2 py-1 text-xs text-muted-foreground">
                    {t(`vat_code_${sale ? 'sale' : 'domestic'}_help_${domesticRate ? 'split' : domestic.state.status}`)}
                  </p>
                  {!sale && (
                    <>
                      <DropdownMenuSeparator />
                      <DropdownMenuLabel>{t('vat_code_reverse_charge_label')}</DropdownMenuLabel>
                    </>
                  )}
                </>
              )}
              {!sale && VOUCHER_LINE_VAT_KINDS.map((kind) => (
                <DropdownMenuRadioItem key={kind} value={kind}>
                  {t(`vat_code_kind_${kind}`)}
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
            {code && (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuLabel>{t('vat_code_rate_label')}</DropdownMenuLabel>
                <DropdownMenuRadioGroup
                  value={String(code.rate)}
                  onValueChange={(value) => {
                    const rate = Number(value)
                    if (isVoucherLineVatRate(rate)) onChange({ kind: code.kind, rate })
                  }}
                >
                  {VOUCHER_LINE_VAT_RATES.map((rate) => (
                    <DropdownMenuRadioItem key={rate} value={String(rate)}>
                      {t('vat_code_rate_option', { rate: Math.round(rate * 100) })}
                    </DropdownMenuRadioItem>
                  ))}
                </DropdownMenuRadioGroup>
              </>
            )}
            {!sale && (
              <>
                <DropdownMenuSeparator />
                <p className="px-2 py-1 text-xs text-muted-foreground">{t('vat_code_help')}</p>
              </>
            )}
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
