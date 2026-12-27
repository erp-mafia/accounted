'use client'

import { Fragment, type ReactNode } from 'react'
import Link from 'next/link'
import { useLocale, useTranslations } from 'next-intl'
import { AttnLine } from '@/components/ui/attn-line'
import { Badge } from '@/components/ui/badge'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { HelpPopover } from '@/components/ui/help-popover'
import {
  Table,
  TableBody,
  TableCell,
  TableFooter,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import { huvudbokDrilldownHref } from '@/lib/reports/report-drilldown'
import { isEuMemberCountry } from '@/lib/vat/eu-countries'
import type { RegistrationDocument, RegistrationVoucher, VatRegistrationReport } from '@/lib/vat/registration-report/types'
import { euSalesListOf } from '@/lib/vat/vat-registration-rules'
import { formatCurrency, formatDate } from '@/lib/utils'

/**
 * The figures of one VAT registration in another country: what
 * lib/vat/registration-report/ worked out, drawn. Nothing is added up here.
 */

const LINK_CLASS = 'underline-offset-[3px] hover:underline'
/** Verifikat and invoices named under a warning; the Excel file names every one. */
const NAMED = 12

/** Always two decimals: a return is typed from these. A dash while an exchange rate is missing. */
const money = (amount: number | null, currency: string) =>
  amount === null ? '-' : formatCurrency(amount, currency, { minimumFractionDigits: 2 })

function Section({ title, help, children }: { title: string; help?: string; children: ReactNode }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          {title}
          {help && (
            <HelpPopover>
              <p>{help}</p>
            </HelpPopover>
          )}
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">{children}</CardContent>
    </Card>
  )
}

/** The return's currency, and what is booked under it. */
function AmountCell({ amount, sek, currency }: { amount: number | null; sek: number | null; currency: string }) {
  return (
    <TableCell className="whitespace-nowrap text-right tabular-nums">
      {money(amount, currency)}
      {sek !== null && <div className="text-xs text-muted-foreground">{money(sek, 'SEK')}</div>}
    </TableCell>
  )
}

function VoucherLink({ voucher }: { voucher: RegistrationVoucher }) {
  return (
    <Link href={`/bookkeeping/${voucher.journal_entry_id}`} className={LINK_CLASS}>
      {formatVoucher(voucher)}
    </Link>
  )
}

const documentHref = ({ invoice_id, supplier_invoice_id }: RegistrationDocument) =>
  invoice_id ? `/invoices/${invoice_id}` : `/supplier-invoices/${supplier_invoice_id}`

function DocumentLink({ document }: { document: RegistrationDocument }) {
  return (
    <Link href={documentHref(document)} className={LINK_CLASS}>
      {document.number ?? formatDate(document.date)}
    </Link>
  )
}

export function VatRegistrationFigures({ report }: { report: VatRegistrationReport }) {
  const t = useTranslations('vat_registration_report')
  const locale = useLocale() === 'en' ? 'en' : 'sv'
  const { period, totals, return_form: form, exchange, tie_out: tieOut } = report
  const { currency } = report.registration
  const message = (item: { message_sv: string; message_en: string }) => (locale === 'en' ? item.message_en : item.message_sv)
  const percent = new Intl.NumberFormat(locale === 'en' ? 'en-US' : 'sv-SE')
  const withRate = (name: string, rate: number | null) => (rate === null ? name : t('with_rate', { name, rate: percent.format(rate) }))
  const toGetBack = (totals.vat_to_pay ?? totals.vat_to_pay_sek) < 0
  /** What is left, without its sign: the label says which way it goes. */
  const left = (amount: number | null) => (amount !== null && toGetBack ? 0 - amount : amount)

  const accountLinks = (accounts: string[]) => (
    <TableCell className="tabular-nums">
      {accounts.map((account, index) => (
        <Fragment key={account}>
          {index > 0 && ', '}
          <Link href={huvudbokDrilldownHref(account, { fromDate: period.start, toDate: period.end })} className={LINK_CLASS}>
            {account}
          </Link>
        </Fragment>
      ))}
    </TableCell>
  )

  const headline = [
    { label: t('output_vat'), amount: totals.output_vat, sek: totals.output_vat_sek },
    { label: t('input_vat'), amount: totals.input_vat, sek: totals.input_vat_sek },
    { label: t(toGetBack ? 'to_get_back' : 'to_pay'), amount: left(totals.vat_to_pay), sek: left(totals.vat_to_pay_sek) },
  ]
  const apart = [
    ...report.settlements.map((voucher) => ({ ...voucher, why: t(voucher.known_by_amount ? 'why_settlement_by_amount' : 'why_settlement') })),
    ...report.unplaced.map((voucher) => ({ ...voucher, why: t(`why_${voucher.reason}`) })),
  ]
  const differences = tieOut.rows.filter((row) => row.difference_sek !== 0)
  // By the country and not by the form: that is missing whole while any one exchange rate is.
  const list = euSalesListOf(report.registration)
  const listed = [
    ...(list === 'one_amount' ? [{ title: t('col_list_amount'), amount: 'return_amount' as const }] : []),
    ...(list === 'credited_apart'
      ? [{ title: t('col_list_sold'), amount: 'return_amount' as const }, { title: t('col_list_credited'), amount: 'return_credited' as const }]
      : []),
  ]
  const hasFigures = report.sales.length > 0 || report.purchases.length > 0

  return (
    <div className="animate-fade-in space-y-6">
      {report.warnings.length > 0 && <AttnLine>{t('attn_warnings')}</AttnLine>}

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
        {headline.map(({ label, amount, sek }) => (
          <div key={label}>
            <div className="text-xs text-muted-foreground">{label}</div>
            <div className="font-display text-xl tabular-nums">{money(amount, currency)}</div>
            <div className="text-xs tabular-nums text-muted-foreground">{money(sek, 'SEK')}</div>
          </div>
        ))}
      </div>
      {report.nil_return && (
        // The two countries whose return is mapped both want one; elsewhere it is for the reader to find out.
        <p className="text-[13px] text-muted-foreground">{t(form ? `nil_file_anyway_${form.form}` : 'nil_check_country')}</p>
      )}

      {report.warnings.length > 0 && (
        <Section title={t('heading_warnings')}>
          {report.warnings.map((warning) => {
            const links = [
              ...warning.vouchers.map((voucher) => <VoucherLink key={voucher.journal_entry_id} voucher={voucher} />),
              ...warning.documents.map((document) => <DocumentLink key={documentHref(document)} document={document} />),
            ]
            return (
              <div key={warning.code} className="text-[13px]">
                <p>{message(warning)}</p>
                {links.length > 0 && (
                  <p className="mt-1 text-xs tabular-nums text-muted-foreground">
                    {links.slice(0, NAMED).map((link, index) => (
                      <Fragment key={link.key}>
                        {index > 0 && ', '}
                        {link}
                      </Fragment>
                    ))}
                    {links.length > NAMED && ` ${t('more_named', { count: links.length - NAMED })}`}
                  </p>
                )}
              </div>
            )
          })}
        </Section>
      )}

      {form && hasFigures && (
        <Section title={t(`heading_form_${form.form}`)} help={t(`form_help_${form.form}`)}>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t('col_line')}</TableHead>
                <TableHead>{t('col_what')}</TableHead>
                <TableHead className="text-right">{t('col_base')}</TableHead>
                <TableHead className="text-right">{t('col_vat')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody className="stagger-enter">
              {form.lines.map((line) => (
                <TableRow key={line.line}>
                  <TableCell className="whitespace-nowrap tabular-nums">
                    {line.line}
                    {line.code && <span className="text-muted-foreground"> ({line.code})</span>}
                  </TableCell>
                  <TableCell>{locale === 'en' ? line.label_en : line.label_sv}</TableCell>
                  <TableCell className="text-right tabular-nums">{line.base !== null && formatCurrency(line.base, currency)}</TableCell>
                  <TableCell className="text-right tabular-nums">{line.vat !== null && formatCurrency(line.vat, currency)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
            <TableFooter>
              <TableRow>
                <TableCell colSpan={3} className="font-medium">{t(form.vat_to_pay < 0 ? 'to_get_back' : 'to_pay')}</TableCell>
                <TableCell className="text-right font-medium tabular-nums">{formatCurrency(Math.abs(form.vat_to_pay), currency)}</TableCell>
              </TableRow>
            </TableFooter>
          </Table>
          {form.notes.map((note) => (
            <p key={note.code} className="text-[13px] text-muted-foreground">{message(note)}</p>
          ))}
        </Section>
      )}

      {report.sales.length > 0 && (
        <Section title={t('heading_sales')}>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t('col_kind')}</TableHead>
                <TableHead className="text-right">{t('col_base')}</TableHead>
                <TableHead className="text-right">{t('col_vat')}</TableHead>
                <TableHead>{t('col_accounts')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody className="stagger-enter">
              {report.sales.map((row) => (
                <TableRow key={`${row.kind}-${row.rate ?? 'none'}`}>
                  <TableCell>
                    {row.kind === 'local' && row.rate === null ? t('sale_local_no_rate') : withRate(t(`sale_${row.kind}`), row.rate)}
                    {row.credited_base !== null && row.credited_base !== 0 && (
                      <div className="text-xs tabular-nums text-muted-foreground">
                        {t('credited', { amount: money(row.credited_base, currency) })}
                      </div>
                    )}
                  </TableCell>
                  <AmountCell amount={row.base} sek={row.base_sek} currency={currency} />
                  <AmountCell amount={row.vat} sek={row.vat_sek} currency={currency} />
                  {accountLinks(row.accounts)}
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Section>
      )}

      {report.purchases.length > 0 && (
        <Section title={t('heading_purchases')}>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t('col_kind')}</TableHead>
                <TableHead className="text-right">{t('col_base')}</TableHead>
                <TableHead className="text-right">{t('col_vat_owed')}</TableHead>
                <TableHead className="text-right">{t('col_vat_deductible')}</TableHead>
                <TableHead>{t('col_accounts')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody className="stagger-enter">
              {report.purchases.map((row) => (
                <TableRow key={`${row.kind}-${row.rate ?? 'none'}`}>
                  <TableCell>{withRate(t(`purchase_${row.kind}`), row.rate)}</TableCell>
                  <AmountCell amount={row.base} sek={row.base_sek} currency={currency} />
                  <AmountCell amount={row.vat_owed} sek={row.vat_owed_sek} currency={currency} />
                  <AmountCell amount={row.vat_deductible} sek={row.vat_deductible_sek} currency={currency} />
                  {accountLinks(row.accounts)}
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Section>
      )}

      {report.eu_sales.length > 0 && (
        <Section title={t('heading_eu_sales')} help={t(list === 'credited_apart' ? 'eu_sales_help_FR' : 'eu_sales_help')}>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t('col_buyer_number')}</TableHead>
                <TableHead>{t('col_buyer')}</TableHead>
                <TableHead className="text-right">{t('col_amount')}</TableHead>
                {listed.map(({ title }) => <TableHead key={title} className="text-right">{title}</TableHead>)}
              </TableRow>
            </TableHeader>
            <TableBody className="stagger-enter">
              {report.eu_sales.map((row) => (
                <TableRow key={`${row.buyer_vat_number ?? 'none'}-${row.customer_id ?? 'none'}`}>
                  <TableCell className="tabular-nums">
                    <span className="inline-flex flex-wrap items-center gap-2">
                      {row.buyer_vat_number && <span data-ph-mask="">{row.buyer_vat_number}</span>}
                      {row.problem && <Badge variant="warning">{t(`buyer_${row.problem}`)}</Badge>}
                    </span>
                  </TableCell>
                  <TableCell data-ph-mask="">
                    {row.customer_id ? (
                      <Link href={`/customers/${row.customer_id}`} className={LINK_CLASS}>
                        {row.buyer_name ?? '-'}
                      </Link>
                    ) : (
                      row.buyer_name ?? '-'
                    )}
                  </TableCell>
                  <AmountCell amount={row.amount} sek={row.amount_sek} currency={currency} />
                  {listed.map(({ title, amount }) => {
                    const value = row[amount]
                    return (
                      <TableCell key={title} className="text-right tabular-nums">
                        {value === null ? '-' : formatCurrency(value, currency)}
                      </TableCell>
                    )
                  })}
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Section>
      )}

      {apart.length > 0 && (
        <Section title={t('heading_apart')} help={t('apart_help')}>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t('col_voucher')}</TableHead>
                <TableHead>{t('col_date')}</TableHead>
                <TableHead>{t('col_description')}</TableHead>
                <TableHead>{t('col_why')}</TableHead>
                <TableHead className="text-right">{t('output_vat')}</TableHead>
                <TableHead className="text-right">{t('input_vat')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody className="stagger-enter">
              {apart.map((voucher) => (
                <TableRow key={`${voucher.journal_entry_id}-${voucher.why}`}>
                  <TableCell className="tabular-nums"><VoucherLink voucher={voucher} /></TableCell>
                  <TableCell className="date-figures">{formatDate(voucher.entry_date)}</TableCell>
                  <TableCell className="max-w-64 truncate">{voucher.description}</TableCell>
                  <TableCell>{voucher.why}</TableCell>
                  <TableCell className="whitespace-nowrap text-right tabular-nums">{money(voucher.output_vat_sek, 'SEK')}</TableCell>
                  <TableCell className="whitespace-nowrap text-right tabular-nums">{money(voucher.input_vat_sek, 'SEK')}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Section>
      )}

      {differences.length > 0 && (
        <Section title={t('heading_differences')}>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t('col_accounts')}</TableHead>
                <TableHead className="text-right">{t('col_ledger')}</TableHead>
                <TableHead className="text-right">{t('col_difference')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {differences.map((row) => (
                <TableRow key={`${row.purpose}-${row.rate ?? 'none'}`}>
                  {accountLinks(row.accounts)}
                  <TableCell className="whitespace-nowrap text-right tabular-nums">{money(row.ledger_sek, 'SEK')}</TableCell>
                  <TableCell className="whitespace-nowrap text-right tabular-nums">{money(row.difference_sek, 'SEK')}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Section>
      )}

      <div className="space-y-1 text-xs text-muted-foreground">
        {exchange.source && exchange.translated_vouchers > 0 && (
          <p>
            {t(`exchange_${exchange.source}`, { count: exchange.translated_vouchers })}
            {/* Member states accept the ECB's rate, unless they use the one for customs (Directive 2006/112/EC, article 91(2)). */}
            {!isEuMemberCountry(report.registration.country) && ` ${t('exchange_outside_eu')}`}
          </p>
        )}
        {tieOut.ok && hasFigures && <p>{t('tie_out_ok')}</p>}
      </div>
    </div>
  )
}
